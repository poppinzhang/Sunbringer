# Voice input

Press the microphone or `mod+shift+d` on web or desktop. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. Use desktop for remote HTTP hosts.

## Choose where audio goes

Open **Settings → Voice → Transcribe with** (**Transcribe on** on mobile).

- **On device**. Mobile defaults to local recognition on iOS 26+ or Android 12+ with compatible Google speech services. Keep Android open. macOS 26+ desktop also offers Apple Speech.
- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

**Remove filler words** drops hesitations such as “um” and “uh” by default. On web and desktop, turn it off in **Settings → Voice → Advanced → Recognition**. Apple Speech and on-device mobile dictation handle speech separately.

For English output from an installed transcription model, supported servers automatically download a cleanup model (about 27 MB) from GitHub on first use. It runs locally on the server and can also fix punctuation, numbers, and false starts. While it downloads or if it’s unavailable, the server uses a word list. Multilingual auto-detection also uses the word list unless you select **Translate to English**.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. Add unusual terms to your dictionary. To hide the microphone turn off both transcription and raw audio, or disable **Enable dictation** on mobile.

## Read aloud

Choose a voice provider in voice settings to listen to messages on the web, desktop or mobile. A third-party voice provider uses the credential you supply.

For local voices, the server administrator can set `SUNBRINGER_SPEECH_ARTIFACT_MIRROR` to an HTTP or HTTPS directory and restart the server. Host each pinned file at `<mirror>/<id>/<revision>/<filename>`, including nested filename directories. The runtime, eSpeak data and voice samples use `audio-cpp/runtime` as their ID. The model manifest specifies each file's size and SHA-256. Without a mirror, an already installed model can play and local downloads are unavailable.
