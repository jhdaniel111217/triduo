<p align="center"><img src="website/icon.png" width="96" alt="Triduo"></p>

# Triduo

**Three AIs. One finished project.**

Describe what you want, and Triduo puts Gemini, ChatGPT, and Claude on one team.
A commander AI plans the work and splits it up, the other AIs build their parts at
the same time, and Triduo tests the result and fixes what breaks until it works.

## How it works

1. **Plan** – the commander reads your request, splits it into parts, and decides how they fit together.
2. **Build together** – each AI builds its part in parallel.
3. **Check for real** – Triduo runs tests, opens web pages in a browser, and renders 3D scenes in Blender, then an AI reviews the result.
4. **Fix until it works** – errors go back to the AI that wrote the code; if it gets stuck, another AI takes over.

After a run you can ask the commander why something was built the way it was, or ask for a change.

## Features

- **Uses the official AI tools** – Triduo runs Claude Code, Codex, and Google's Antigravity server on your computer. You sign in through each provider's own flow, and Triduo doesn't read or store your AI account login.
- **Blender 3D, checked by eye** – GLB, FBX, and .blend output, rendered and reviewed before you see it.
- **Web apps tested in a browser** – pages are opened, screenshotted, and checked for errors and layout.
- **Fast or Quality** – Quality adds a code review by a second AI and extra rounds of visual review.
- **Your files stay on your computer** – projects are written to a local folder.

## Download

- [Download for macOS](https://github.com/jhdaniel111217/triduo-releases/releases/latest/download/Triduo_aarch64.dmg) (Apple silicon)
- [Download for Windows](https://github.com/jhdaniel111217/triduo-releases/releases/latest/download/Triduo_x64-setup.exe) (Windows 10 and 11)

All versions are on the [releases page](https://github.com/jhdaniel111217/triduo-releases/releases) and at [triduo.dev](https://triduo.dev).

Requirements: a Gemini, ChatGPT, or Claude account (Claude needs a paid plan); Blender for 3D, Node.js for web apps.

The macOS build is not notarized yet. If macOS blocks it, open System Settings → Privacy & Security and click "Open Anyway".

## Good to know

- Triduo is built on generative AI. Gemini, ChatGPT, and Claude plan, write, and check your project, and they can be wrong. Review the code and files before you run, ship, or publish them.
- Triduo signs in with your own AI accounts, and each account follows its provider's terms: [Google (Gemini)](https://geminicli.com/docs/tos-privacy), [OpenAI](https://openai.com/policies/terms-of-use), [Anthropic](https://www.anthropic.com/legal/consumer-terms). Providers can change what third-party apps may do with a subscription, and how you use your accounts is up to you.
- Claude needs a paid plan (Pro or Max).

## Build from source

Triduo is a [Tauri 2](https://tauri.app) app (Rust + React + TypeScript).

```bash
# prerequisites: Node.js 20+, Rust (stable), and the Tauri system dependencies
npm install
npm run tauri dev     # run in development
npm run tauri build   # build an installer
```

The app lives in `src/` (React UI) and `src-tauri/` (Rust backend). The homepage is in `website/`.

## Contributing

Issues and pull requests are welcome. Please open an issue first for large changes.

## License

Licensed under the [Apache License 2.0](LICENSE).

Gemini, ChatGPT, and Claude are trademarks of their respective owners. Triduo is not affiliated with them.
