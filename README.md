# argolink-cli

Let your AI assistant make images, videos and audio with your [ArgoLink](https://argolink.io/en) account. Works with Claude Code, Codex, Cursor and any other assistant that can run commands.

> **Unofficial.** This project is not made or supported by ArgoLink.

## Start

**1.** Copy this to your AI assistant:

```text
Install argolink-cli by running "npm install -g argolink-cli" and then "argolink setup".
If Node.js is missing, help me install it first.
```

**2.** A page opens in your browser. Follow its three steps to connect your ArgoLink account.

**3.** Start a new chat and ask for what you want:

> Make a picture of a lighthouse at dawn, then turn it into a 5-second video.

That's all. Files are saved in a folder called `argolink-output`.

## What it costs

The tool is free. ArgoLink charges your prepaid balance for each result. With the default models:

| | Price (December 2026) |
|---|---|
| Picture | about $0.02 |
| 5-second video in 1080p | about $0.11 |
| 10 seconds of speech or music | about $0.02 |

Two things protect your balance:

- Anything over $1, and anything whose price can't be worked out in advance, is refused until you agree.
- You can set a **quota** on your ArgoLink key. Your AI can then never spend more than that.

## Use it yourself

```bash
argolink image "a lighthouse at dawn" --ratio 16:9
argolink image "make the sky pink" --image photo.jpg
argolink video "waves roll in slowly" --start photo.jpg
argolink audio "A calm voice says: Welcome back."
```

| Command | What it does |
|---|---|
| `argolink image`, `video`, `audio` | Make something. Add `--help` for all options |
| `argolink wait` | Get a result that was still being made |
| `argolink jobs` | Show recent results |
| `argolink models [name]` | Show models, options and prices |
| `argolink default [model]` | Show or change the model used when you don't name one |
| `argolink balance` | Show the money left |
| `argolink login`, `logout` | Change or remove the API key |

Useful options: `--dry-run` shows the price without paying, `-o` picks the file or folder, and `--json` prints the result for scripts. To raise the $1 limit for one command, add `--yes`.

### Choosing a model

You don't have to, but you can use any image, video or audio model on ArgoLink. Tell your assistant, for example, "use Seedance 2.5", or:

```bash
argolink video "waves roll in slowly" --model seedance-2.5   # just this time
argolink default seedance-2.5                                # every time from now on
argolink default reset                                       # back to the built-in models
```

The built-in models are `nano-banana-3`, `gemini-omni-1.2-flash` and `seed-audio-1.5`.

## Your key and files

- The API key is saved in `~/.argolink/credentials.json` on your computer and sent only to ArgoLink. You can also set `ARGOLINK_API_KEY` instead.
- Files you use as references are sent to ArgoLink. There is no tracking.
- `argolink setup` adds a short instruction file for your assistant to `~/.agents/skills/argolink` and, if you use Claude Code, `~/.claude/skills/argolink`.

To remove everything: run `npm uninstall -g argolink-cli` and delete `~/.argolink` and those two folders.

## Problems

| Message | Fix |
|---|---|
| Not connected | Run `argolink login` |
| Not enough balance | Add money in your [ArgoLink wallet](https://argolink.io/app/wallet) |
| Still working | Normal for videos. Run `argolink wait` |
| May have been charged | The connection dropped or ArgoLink failed after taking the job. Check your ArgoLink console before trying again |
| `argolink: command not found` | Use `npx -y argolink-cli` in place of `argolink` |

Found a bug? [Open an issue](https://github.com/MartinTabz/argolink-cli/issues). Never include your API key.

## Development

Needs Node.js 20 or newer. `npm install`, then `npm test`. The tests use a local fake server and cost nothing.

[MIT](./LICENSE)
