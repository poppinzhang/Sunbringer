package tailnet

import (
	"context"
	"crypto/rand"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

const presentationPrefix = "/.sunbringer/media/"
const assetScope = "/api/assets"
const assetAliasPrefix = assetScope + "/~"

var nestedPathEscape = regexp.MustCompile("(?i)%(25|2e|2f|5c)")

type presentationTarget struct{ scope, ticket string }
type presentationEntry struct {
	presentationTarget
	expires time.Time
}

// A binding owns both indexes. Retiring its listener revokes even aliases that a
// suspended native player retained, including when the same port is reclaimed.
type presentationTickets struct {
	sync.Mutex
	byAlias  map[string]presentationEntry
	byTarget map[presentationTarget]string
	sweep    time.Time
}

func (p *presentationTickets) issue(scope, ticket string) string {
	switch scope {
	case assetScope, "/api/device-hub", "/api/preview-stream", "/api/preview/tunnel":
	default:
		return ""
	}
	if ticket == "" || strings.ContainsAny(ticket, "/\\%?#\r\n") || ticket == "." || ticket == ".." {
		return ""
	}
	p.Lock()
	defer p.Unlock()
	now := time.Now()
	if p.byAlias == nil {
		p.byAlias = make(map[string]presentationEntry)
		p.byTarget = make(map[presentationTarget]string)
	}
	if !now.Before(p.sweep) {
		for id, entry := range p.byAlias {
			if !now.Before(entry.expires) {
				delete(p.byAlias, id)
				delete(p.byTarget, entry.presentationTarget)
			}
		}
		p.sweep = now.Add(time.Minute)
	}
	target := presentationTarget{scope, ticket}
	id := p.byTarget[target]
	if id == "" {
		id = rand.Text()
		p.byTarget[target] = id
	}
	// The peer enforces the signed expiry. Keep a mounted URL stable through the
	// longest asset lifetime (including the HTML cache bucket), then reclaim it.
	p.byAlias[id] = presentationEntry{target, now.Add(2 * time.Hour)}
	if scope == assetScope {
		// The EPUB viewer accepts only assets under /api/assets/.
		return assetAliasPrefix + id
	}
	return presentationPrefix + id
}

// PresentationTicket returns a local path. Only the verified upstream hop sees the ticket.
func PresentationTicket(origin, scope, ticket string) string {
	listeners.Lock()
	defer listeners.Unlock()
	b := activeBindingLocked(origin)
	if b == nil {
		return ""
	}
	return b.presentation.issue(scope, ticket)
}

type presentationRequestKey struct{}

func (p *presentationTickets) restore(req *http.Request) bool {
	path := req.URL.EscapedPath()
	local, asset := strings.CutPrefix(path, assetAliasPrefix)
	if !asset {
		var ok bool
		if local, ok = strings.CutPrefix(path, presentationPrefix); !ok {
			return false
		}
	}
	id, suffix, hasSuffix := strings.Cut(local, "/")
	p.Lock()
	entry, found := p.byAlias[id]
	p.Unlock()
	if !found || asset != (entry.scope == assetScope) || !time.Now().Before(entry.expires) {
		return false
	}
	// Keep both the signed asset subtree and stream endpoint intact after URL decoding.
	decoded, err := url.PathUnescape(suffix)
	if err != nil || strings.ContainsAny(decoded, "\\\x00\r\n") || nestedPathEscape.MatchString(decoded) {
		return false
	}
	for segment := range strings.SplitSeq(decoded, "/") {
		if segment == "." || segment == ".." || (segment == "" && hasSuffix) {
			return false
		}
	}
	upstream := *req.URL
	if asset {
		if !hasSuffix || (req.Method != http.MethodGet && req.Method != http.MethodHead) {
			return false
		}
		upstream.RawPath = assetScope + "/" + entry.ticket + "/" + suffix
	} else {
		if entry.scope == "/api/preview/tunnel" && hasSuffix {
			return false
		}
		upstream.RawPath = entry.scope
		if hasSuffix {
			upstream.RawPath += "/" + suffix
		}
		query := upstream.Query()
		query.Set("wsTicket", entry.ticket)
		upstream.RawQuery = query.Encode()
	}
	path, err = url.PathUnescape(upstream.RawPath)
	if err != nil {
		return false
	}
	upstream.Path = path
	req.URL = &upstream
	return true
}

func (b *proxyBinding) serveHTTP(w http.ResponseWriter, req *http.Request) {
	if strings.HasPrefix(req.URL.Path, presentationPrefix) || strings.HasPrefix(req.URL.Path, assetAliasPrefix) {
		req = req.WithContext(context.WithValue(req.Context(), presentationRequestKey{}, true))
		if !b.presentation.restore(req) {
			http.Error(w, "presentation unavailable", http.StatusGone)
			return
		}
	}
	b.proxy.ServeHTTP(w, req)
}
