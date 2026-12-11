// Finds credentials a person typed into a message. The rules and the checks that keep code,
// paths, ids and versions from reading as secrets are adapted from magpie's `internal/redact`
// (https://github.com/yetone/magpie, MIT, Copyright (c) 2026 yetone).

export const SECRET_KINDS = ["PRIVATE_KEY", "API_KEY", "TOKEN", "PASSWORD", "SECRET"] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];

export interface DetectedSecret {
  readonly kind: SecretKind;
  readonly start: number;
  readonly end: number;
}

type Accept = (value: string, text: string, start: number, end: number) => boolean;

interface Rule {
  readonly kind: SecretKind;
  readonly pattern: RegExp;
  /** Characters that may not touch either side of the match. */
  readonly bound?: RegExp;
  /** The secret is group 1, which ends `tail` characters before the match does. */
  readonly tail?: number;
  /** A value that is itself the next assignment is skipped and read under its own name. */
  readonly field?: boolean;
  readonly accept?: Accept;
}

const TOKEN_CHAR = /[A-Za-z0-9_-]/;
const ALNUM_CHAR = /[A-Za-z0-9]/;
const QUOTE = String.raw`(?:\\?["'])?`;
const SECRET_CHAR = String.raw`[A-Za-z0-9_\-./+=~!@#%^&*]`;
const SECRET_NAMES = String.raw`password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|priv[_-]?key|credential`;
const CJK_PASSWORD_NAMES =
  "密码|密碼|口令|PIN码|PIN碼|PIN 码|安全码|安全碼|パスワード|暗証番号|비밀번호|암호|비번";
const CJK_KEY_NAMES =
  "密钥|密鑰|秘钥|秘鑰|私钥|私鑰|金钥|金鑰|令牌|权杖|權杖|授权码|授權碼|秘密鍵|トークン|シークレット|APIキー|アクセスキー|토큰|비밀키|API 키|API키";
const KEY_SEPARATORS = ["为", "為", "是", "：", ":", "=", "は", "는"];
const QUANTITY_UNITS =
  /^(?:位|比特|字节|字節|个|個|次|秒|毫秒|分钟|分鐘|小时|小時|天|年|bit|byte|ms|sec|min|ビット|バイト|비트|바이트)/;

/** How far back a check reads for a field's name or separator. */
const LOOK_BEHIND = 160;
const before = (text: string, start: number) => text.slice(Math.max(0, start - LOOK_BEHIND), start);

const hasLetter = (value: string) => /[A-Za-z]/.test(value);
const hasDigit = (value: string) => /\d/.test(value);

/** `${PASS}`, `<password>` and `****` stand in for a value. */
const notAVariable = (value: string) =>
  !"$%{<[*".includes(value.charAt(0)) && value.replace(/^[*xX.]+|[*xX.]+$/g, "") !== "";

const secretValue = (value: string) =>
  notAVariable(value) &&
  !value.startsWith("process.env") &&
  !value.startsWith("os.") &&
  hasDigit(value) &&
  hasLetter(value);

const keyValue = (value: string) =>
  notAVariable(value) && hasLetter(value) && (hasDigit(value) || value.length >= 16);

/** A key's characters are random; lower-case words joined by hyphens are an article's address. */
const notASlug = (value: string) =>
  /[A-Z]/.test(value) ||
  !/[^-_0-9a-f]/.test(value.replace(/^sk-/, "")) ||
  value.split(/[-_]/).some((word) => word.length >= 16);

const PATH_ROOTS = new Set([
  ..."Users home tmp private var etc run opt usr mnt Volumes root srv data workspace".split(" "),
  ..."workspaces app Applications Library System proc dev sys nix".split(" "),
]);
const pathValue = (value: string) => {
  if (/[+=]/.test(value)) return false;
  if (/^(?:~\/|\.\.?\/)./.test(value)) return true;
  const [, first, rest] = /^\/([^/]*)\/(.*)$/s.exec(value) ?? [];
  return first !== undefined && rest !== "" && PATH_ROOTS.has(first);
};

const VERSION =
  /^(?:[~^]|[<>=!~]=?|==)?[vV]?\d+(?:\.\d+)+(?:[-+._]?(?:(?:alpha|beta|rc|pre|preview|post|dev|canary|next|nightly|snapshot|release|final|ga|stable|build|incubating)\d*|[abcmABCM]\d+|\d+))*$/i;
const TIMESTAMP =
  /^\d{4}-\d{1,2}-\d{1,2}[Tt]\d{1,2}(?::\d{1,2}){0,2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})?$/;
const LINE_REF = /^L?\d+(?:[-–:]L?\d+)*[.,;:]?$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const IDENTIFIER_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/;
const SECRET_WORDS = new Set(
  "token tokens secret secrets password passwords passwd pwd key keys apikey credential credentials".split(
    " ",
  ),
);

const identifierWords = (value: string) =>
  value.split(/[_.]/).flatMap((part) => part.split(/(?<=[a-z])(?=[A-Z])/));

/** `refreshToken2` and `env.SECRET_V2` name a secret in code; `Passw0rd123` is one. */
const namesASecret = (value: string) => {
  if (!IDENTIFIER.test(value)) return false;
  if (!/^[a-z]/.test(value) && !/[_.]/.test(value)) return false;
  const words = identifierWords(value).filter(hasLetter);
  return (
    words.length >= 2 &&
    words.some((word) => SECRET_WORDS.has(word.replace(/\d.*$/, "").toLowerCase()))
  );
};

/** A call, or a type or read that code goes on from, names a secret without being one. */
const notCode: Accept = (value, text, start, end) => {
  if (!IDENTIFIER_PATH.test(value)) return true;
  const rest = text.slice(end, end + 16).replace(/^[ \t]+/, "");
  if (rest.startsWith("(")) return false;
  const quoted = text[start - 1] === '"' || text[start - 1] === "'";
  if (quoted || !before(text, start).trimEnd().endsWith(":")) return true;
  return rest === "" || !";,)}]|?&<>".includes(rest.charAt(0));
};

const ID_WORDS = new Set(
  "page next cursor continuation csrf xsrf trace request idempotency sync nonce hash digest checksum sha fingerprint etag cache commit object blob file content revision rev partition shard bucket dedup dedupe lookup row sort".split(
    " ",
  ),
);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A hash's hex digits short of 32, letters and digits both: a short commit, a cache's key. */
const digestShaped = (value: string) => {
  if (value.length < 16 || value.length >= 32 || !/^(?:[0-9a-f]+|[0-9A-F]+)$/.test(value)) {
    return false;
  }
  const digits = value.match(/\d/g)?.length ?? 0;
  const least = Math.max(3, Math.floor(value.length / 8));
  return digits >= least && value.length - digits >= least;
};
const idShaped = (value: string) =>
  UUID.test(value) || /^[0-9a-fA-F]{32,}$/.test(value) || digestShaped(value);

/** The words of the field name that ends just before the value at `start`. */
const fieldWords = (text: string, start: number) => {
  const name = /([A-Za-z0-9_.-]+)["'\\]*[ \t]*[:=][ \t]*["'\\]*$/.exec(before(text, start))?.[1];
  return name === undefined
    ? []
    : name
        .split(/[_.-]/)
        .flatMap((part) => part.split(/(?<=[a-z])(?=[A-Z])/))
        .filter(Boolean)
        .map((word) => word.toLowerCase());
};

const KEY_PHRASE =
  /\b(?:api|access|secret|private|signing|licen[sc]e) key["'\\]*[ \t]*[:=][ \t]*["'\\]*$/i;

/** An id is a secret only under a credential's name: `refresh_token`, not `cache_key` or `token_id`. */
const notAnId: Accept = (value, text, start) => {
  if (!idShaped(value)) return true;
  const words = fieldWords(text, start);
  if (words.length === 0) return digestShaped(value);
  if (words.length === 1 && words[0] === "key") return KEY_PHRASE.test(before(text, start));
  return (
    !["id", "ids", "uuid", "guid"].includes(words.at(-1)!) &&
    !words.some((word) => ID_WORDS.has(word))
  );
};

const fieldAt: Accept = (value, text, start, end) =>
  notCode(value, text, start, end) &&
  !value.startsWith("=") &&
  !LINE_REF.test(value) &&
  !pathValue(value) &&
  !namesASecret(value) &&
  !VERSION.test(value) &&
  !TIMESTAMP.test(value) &&
  notAnId(value, text, start, end);

/** An upper-case name that only ends in KEY holds no secret when it finds data. */
const notAPlainKey = (text: string, start: number) => {
  const name = fieldWords(text, start).join("_");
  return !/(?:sort|cache|prompt_cache|public)_key$/.test(name);
};

/** A header's credential or cookie pairs, not prose that begins with the header's name. */
const headerValue = (value: string) => {
  const trimmed = value.trim();
  if (trimmed === "" || !notAVariable(trimmed)) return false;
  const fields = trimmed.split(/\s+/);
  if (fields.length === 1 || (fields.length === 2 && /^[A-Za-z]+$/.test(fields[0]!))) {
    const credential = fields.at(-1)!;
    return credential.length >= 8 && notAVariable(credential) && /[^A-Za-z]/.test(credential);
  }
  const pairs = trimmed
    .split(";")
    .map((pair) => pair.trim())
    .filter(Boolean);
  return (
    trimmed.includes("=") &&
    pairs.every((pair) => {
      const separator = pair.indexOf("=");
      return separator > 0 && !/[ \t]/.test(pair.slice(0, separator));
    })
  );
};

/** `postgres:postgres@` and a password that is also the host or path hide nothing. */
const hiddenInUrl: Accept = (value, text, start, end) => {
  const scheme = text.lastIndexOf("//", start);
  if (scheme < 0 || text[start - 1] !== ":") return true;
  if (text.slice(scheme + 2, start - 1) === value) return false;
  const rest = /^[^ \t\r\n"'<>`\\)\]}]*/.exec(text.slice(end + 1))?.[0] ?? "";
  return !rest.split(/[/:.?#&=;,@]/).includes(value);
};

/** A key said in a message: letters and digits, or six digits right after a separator that count nothing. */
const keyAt: Accept = (value, text, start, end) => {
  if (pathValue(value) || VERSION.test(value) || TIMESTAMP.test(value)) return false;
  if (keyValue(value)) return true;
  if (value.length < 6 || /\D/.test(value)) return false;
  const lead = before(text, start).replace(/[ \t"'“「\\]+$/, "");
  const after = text.slice(end, end + 16).replace(/^[ \t]+/, "");
  return (
    KEY_SEPARATORS.some((separator) => lead.endsWith(separator)) && !QUANTITY_UNITS.test(after)
  );
};

const cjkNamed = (names: string) =>
  new RegExp(
    String.raw`(?:${names})[ \t]*(?:[:：=][ \t]*|[为為是][ \t]*[:：]?[ \t]*|は[ \t]*|는[ \t]*)?(?:\\?["'“「])?(${SECRET_CHAR}{3,63}[A-Za-z0-9_\-/+=~!@#%^&*])`,
    "gi",
  );

const RULES: ReadonlyArray<Rule> = [
  {
    kind: "PRIVATE_KEY",
    pattern:
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g,
  },
  {
    kind: "API_KEY",
    pattern: /sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g,
    bound: TOKEN_CHAR,
    accept: notASlug,
  },
  {
    kind: "API_KEY",
    pattern: /[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}/g,
    bound: TOKEN_CHAR,
    accept: secretValue,
  },
  {
    kind: "API_KEY",
    pattern: /ark-[A-Za-z0-9][A-Za-z0-9_-]{15,}/g,
    bound: TOKEN_CHAR,
    accept: secretValue,
  },
  {
    kind: "API_KEY",
    pattern:
      /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,})/g,
    bound: TOKEN_CHAR,
  },
  { kind: "API_KEY", pattern: /AIza[0-9A-Za-z_-]{35}/g, bound: TOKEN_CHAR },
  { kind: "API_KEY", pattern: /xox[abposr]-[0-9A-Za-z-]{10,}/g, bound: TOKEN_CHAR },
  { kind: "API_KEY", pattern: /(?:sk|rk)_live_[0-9A-Za-z]{20,}/g, bound: TOKEN_CHAR },
  { kind: "API_KEY", pattern: /(?:AKIA|ASIA)[0-9A-Z]{16}/g, bound: ALNUM_CHAR },
  {
    kind: "API_KEY",
    pattern:
      /(?:hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})/g,
    bound: TOKEN_CHAR,
  },
  { kind: "API_KEY", pattern: /cf(?:ut|at|k|oat)_[A-Za-z0-9_-]{40,}/g, bound: TOKEN_CHAR },
  { kind: "API_KEY", pattern: /v1\.0-[A-Za-z0-9]{16,}-[A-Za-z0-9]{40,}/g, bound: TOKEN_CHAR },
  { kind: "TOKEN", pattern: /eyJhIjoi[A-Za-z0-9+/_-]{40,}={0,2}/g, bound: TOKEN_CHAR },
  {
    kind: "TOKEN",
    pattern: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    bound: TOKEN_CHAR,
  },
  {
    kind: "SECRET",
    pattern: /x-auth-(?:user-service-)?key["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9._-]{16,})/gi,
    tail: 0,
    accept: notAVariable,
  },
  {
    kind: "PASSWORD",
    pattern: /:\/\/[^\s:@/?#"'<>]*:([^\s@/?#"'<>]{3,})@/g,
    tail: 1,
    accept: (value, text, start, end) =>
      notAVariable(value) && hiddenInUrl(value, text, start, end),
  },
  {
    kind: "SECRET",
    pattern: new RegExp(
      String.raw`(?:${SECRET_NAMES})[A-Za-z0-9_.-]*${QUOTE}[ \t]*[:=][ \t]*${QUOTE}(${SECRET_CHAR}{8,})`,
      "gi",
    ),
    tail: 0,
    field: true,
    accept: (value, text, start, end) => secretValue(value) && fieldAt(value, text, start, end),
  },
  {
    kind: "SECRET",
    pattern: new RegExp(
      String.raw`_(?:KEY|PASS)${QUOTE}[ \t]*[:=][ \t]*${QUOTE}(${SECRET_CHAR}{8,})`,
      "g",
    ),
    tail: 0,
    field: true,
    accept: (value, text, start, end) =>
      secretValue(value) && notAPlainKey(text, start) && fieldAt(value, text, start, end),
  },
  {
    kind: "SECRET",
    pattern: /^[ \t]*(?:authorization|cookie)[ \t]*:[ \t]*(\S[^\r\n]{7,})/gim,
    tail: 0,
    accept: headerValue,
  },
  {
    kind: "SECRET",
    pattern: new RegExp(
      String.raw`(?:^|[^A-Za-z0-9_.-])${QUOTE}key${QUOTE}[ \t]*[:=][ \t]*${QUOTE}(${SECRET_CHAR}{16,})`,
      "gi",
    ),
    tail: 0,
    field: true,
    accept: (value, text, start, end) => secretValue(value) && fieldAt(value, text, start, end),
  },
  {
    kind: "PASSWORD",
    pattern: cjkNamed(CJK_PASSWORD_NAMES),
    tail: 0,
    field: true,
    accept: notAVariable,
  },
  { kind: "SECRET", pattern: cjkNamed(CJK_KEY_NAMES), tail: 0, field: true, accept: keyAt },
  {
    kind: "SECRET",
    pattern: new RegExp(
      String.raw`(?:${SECRET_NAMES}|pwd|api[ ]key|access[ ]key|secret[ ]key|key|\bpin(?:[ ]?code)?)${QUOTE}[ \t]*(?:[为為是][ \t]*[:：]?|：)[ \t]*(?:\\?["'“「])?(${SECRET_CHAR}{3,}[A-Za-z0-9_\-/+=~!@#%^&*])`,
      "gi",
    ),
    tail: 0,
    field: true,
    accept: keyAt,
  },
];

const NEXT_FIELD = /^(?:[A-Z_][A-Z0-9_]*|[a-z_][a-z0-9_-]*|--?[A-Za-z][A-Za-z0-9_-]*)=[^=]/;

function ruleMatches(text: string, rule: Rule): Array<DetectedSecret> {
  const found: Array<DetectedSecret> = [];
  const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const whole = match[0];
    const captured = rule.tail === undefined ? whole : match[1]!;
    const value = captured.trimEnd();
    let end = match.index + whole.length - (rule.tail ?? 0) - (captured.length - value.length);
    let start = end - value.length;
    if (rule.field && /[ \t]/.test(text.charAt(start - 1)) && NEXT_FIELD.test(value)) {
      pattern.lastIndex = start;
      continue;
    }
    let secret = value;
    // An Authorization line's scheme stays readable; only its credential is the secret.
    const scheme = /^[A-Za-z]+[ \t]+(?=\S+$)/.exec(secret);
    if (scheme !== null && rule.accept === headerValue) {
      start += scheme[0].length;
      secret = secret.slice(scheme[0].length);
    }
    // A sentence's closing stop is no part of the value.
    if (rule.field && secret.endsWith(".") && /^(?:\s|$)/.test(text.slice(end))) {
      end -= 1;
      secret = secret.slice(0, -1);
    }
    if (rule.bound?.test(text.charAt(start - 1)) || rule.bound?.test(text.charAt(end))) continue;
    if (rule.accept?.(secret, text, start, end) === false) continue;
    found.push({ kind: rule.kind, start, end });
  }
  return found;
}

/** The secrets in `text`, in order and without overlaps: the earlier, then the longer, wins. */
export function detectSecrets(text: string): ReadonlyArray<DetectedSecret> {
  const found = RULES.flatMap((rule) => ruleMatches(text, rule)).sort(
    (a, b) => a.start - b.start || b.end - a.end,
  );
  const kept: Array<DetectedSecret> = [];
  for (const secret of found) {
    if (secret.start >= (kept.at(-1)?.end ?? 0)) kept.push(secret);
  }
  return kept;
}
