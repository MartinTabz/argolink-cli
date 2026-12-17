---
name: argolink
description: Make or edit images, videos, speech, music and sound effects with the user's ArgoLink account, using the argolink command. Use when the user asks to generate, draw, design, edit, animate, film, narrate or voice something, or mentions ArgoLink.
---

# ArgoLink

The `argolink` command makes media and saves it as files. Each result costs the user real money from a prepaid balance. Many users are not technical: do the steps yourself and talk about results, not commands.

## Setup

- `argolink` not found: run `npm install -g argolink-cli`. If that is not permitted, use `npx -y argolink-cli` wherever this page says `argolink`.
- Exit code 3 (not connected): run `argolink login`. A page opens in the user's browser; ask them to paste their key **there**. Never ask for the key in the chat, and never read or print it.

## Make something

```bash
argolink image "a lighthouse at dawn, watercolor" --ratio 16:9
argolink image "make the sky pink" --image photo.jpg
argolink video "the camera moves in slowly" --start photo.jpg --duration 5
argolink audio "A warm woman's voice says: Welcome back. Soft piano underneath."
```

The output prints the path of every saved file. Show or link the file to the user. Open images and check them against the request before you call the work done.

Run `argolink image --help` (or `video`, `audio`) for all options. Run `argolink models <name>` before using a model that is not a default.

## Choosing a model

If the user names a model, use it. Otherwise leave `--model` out unless there is a reason. The built-in defaults are good and cheap, and the user may have chosen their own.

If the user wants a model to be used every time, run `argolink default <model>`. `argolink default` shows the current ones.

| Need | Use |
|---|---|
| Any picture, edits, the same person or product across pictures | default |
| Long text in a picture, posters, `--quality` control | `--model gpt-image-2.6-sunburst` |
| SVG logo or animated GIF | `--format svg` or `--format gif` (billed by tokens, so the price is unknown: ask the user first) |
| Any first video | default (about $0.02 a second) |
| Best video quality, more complex scenes | `--model seedance-2.5` (about $0.20 a second at 720p) |
| Continue an existing video | `--extend clip.mp4 --model wan-3` |

## Prompts

- Write the prompt in English unless text must appear or be spoken in another language. Put that text in quotes.
- Image: subject, setting, style, light, framing.
- Video: one clear action and one camera movement per clip. With `--start`, describe the movement, not the picture.
- Audio: first describe the voice and mood, then `says:` and the exact words.
- Point at reference files by number: `@Image 1`, `@Video 1`, `@Audio 1`.

## Money

- Pictures and audio usually cost a few cents or less. Just make them.
- Before a video, tell the user the price. `--dry-run` shows it for free.
- Make one version first. Offer more instead of making many at once.
- Exit code 4: the price is over $1 or unknown, or the balance is too low. Ask the user. Add `--yes` only after they agree to that price.

## Exit codes

| Code | Meaning | Do this |
|---|---|---|
| 0 | Done | Use the saved files |
| 1 | Failed | Follow the message; a refused prompt needs different wording |
| 2 | Wrong option | Fix it as the message says |
| 3 | Not connected | `argolink login` |
| 4 | Needs money or approval | Ask the user |
| 5 | Still working | Run the `argolink wait <job>` it printed, again if needed. **Never start it again** |
| 6 | May have been charged | **Do not repeat it.** Tell the user what the message says |

Videos often take a few minutes, so code 5 is normal. The work continues in the background even if the command is stopped. `argolink jobs` lists recent results.
