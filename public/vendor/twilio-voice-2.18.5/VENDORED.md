# Twilio Voice JS SDK — vendored, pinned (b552, 2026-11-04)

`twilio-voice.min.js` is `dist/twilio.min.js` from the npm package
**`@twilio/voice-sdk@2.18.5`**, copied in unmodified.

No CDN at runtime. The softphone (`public/js/wren-phone.js`) loads it from this
path and nowhere else, so a nursery with no outbound internet to jsdelivr/unpkg
still gets a working phone, and nobody can swap the SDK under us.

## Provenance (verified on vendoring, 2026-11-04)

| Fact | Value |
|---|---|
| Package | `@twilio/voice-sdk` |
| Version | `2.18.5` (`dist-tags.latest` on 2026-11-04) |
| Tarball | `https://registry.npmjs.org/@twilio/voice-sdk/-/voice-sdk-2.18.5.tgz` |
| npm `dist.shasum` | `11fe3904e7a984a611d7d074176cc8283a6aa7af` — matched |
| npm `dist.integrity` | `sha512-2/tw1IDAIn7j6yFDOln8p93v3aHIxNIN93JwL98cHIlbkSNeU/Jt9zGM/0TvDpNjo+k88lvAew4jgOjKlc9/KA==` — matched |
| `twilio-voice.min.js` sha256 | `35d3cb1b22e309f9884724a89250aecd2de4f1556ad7b67a7bc5e06c73dcb74a` |
| Licence | MIT/Apache — see `LICENSE.md`, copied from the package |

## To upgrade

```bash
V=2.19.0
curl -sSL -o /tmp/tw.tgz "https://registry.npmjs.org/@twilio/voice-sdk/-/voice-sdk-$V.tgz"
# compare sha1sum /tmp/tw.tgz against registry.npmjs.org/@twilio/voice-sdk -> versions[$V].dist.shasum
tar xzf /tmp/tw.tgz -C /tmp
mkdir -p public/vendor/twilio-voice-$V
cp /tmp/package/dist/twilio.min.js public/vendor/twilio-voice-$V/twilio-voice.min.js
cp /tmp/package/LICENSE.md         public/vendor/twilio-voice-$V/LICENSE.md
# then bump TWILIO_SDK_PATH in public/js/wren-phone.js and re-record the hashes here
```

Leave the old directory in place until the new one has rung a real call: the
version is in the path on purpose so a rollback is a one-line edit, not a restore.
