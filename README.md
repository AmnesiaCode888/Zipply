[![Zipply — Uncensored AI coding agent and API](docs/github/zipply-en.jpg)](https://zipply.my?utm_source=github&utm_medium=referral&utm_campaign=readme_en)

<div align="center">

[English](README.md) · [Русский](README.ru.md)　 [![Version](https://img.shields.io/github/v/release/AmnesiaCode888/Zipply?color=1E293B&style=flat-square&logo=github&logoColor=white)](https://github.com/AmnesiaCode888/Zipply/releases)

**[Download](https://zipply.my?utm_source=github&utm_medium=referral&utm_campaign=readme_en) · [Models & pricing](https://zipply.my/pricing?utm_source=github&utm_medium=referral&utm_campaign=readme_en) · [Cost calculator](https://zipply.my/tools/api-cost?utm_source=github&utm_medium=referral&utm_campaign=readme_en) · [API docs](https://zipply.my/docs?utm_source=github&utm_medium=referral&utm_campaign=readme_en)**

</div>

# Zipply — Uncensored AI coding agent and API

Use uncensored models through **Zipply Cloud**. The desktop agent edits project files, runs tests and shows the diff. Connect the same models to your own app through the OpenAI-compatible **Zipply API**. No third-party provider key is needed.

| Goal | Start here |
| --- | --- |
| Work on a local project | Install Desktop for [Windows](https://zipply.my/downloads/latest/windows) or [Linux](https://zipply.my/downloads/latest/linux). In Provider and models, select Zipply account. |
| Build with uncensored models | Create a Zipply API key and run the [Python](examples/zipply-api/chat.py) or [Node.js](examples/zipply-api/chat.mjs) example. |
| Keep your existing provider | Choose the custom API option for OpenRouter, Anthropic or an OpenAI-compatible server. |

## Your first Zipply API request

**Uncensored AI models via Zipply API.** Open the [request builder](https://zipply.my/tools/uncensored-api?utm_source=github&utm_medium=referral&utm_campaign=api_builder_en) or run `node examples/zipply-api/models.mjs` from the project root (Node.js 18+). The [example](examples/zipply-api/models.mjs) lists chat models tagged `uncensored` and links to a code sample for each model. Browsing the catalog is free and requires no key.

Open the API dashboard, select **Overview and keys → Create key**, and set the `ZIPPLY_API_KEY` environment variable. Keep the key out of your repository. Run **one** command from the project root. Each call uses API balance.

```bash
python examples/zipply-api/chat.py "Write a test for an empty name"
node examples/zipply-api/chat.mjs "Write a test for an empty name"
```

Both examples use standard libraries and default to `glm-5.3-flash`. Set `ZIPPLY_MODEL` to choose another ID. Look for the `uncensored` tag in the [live catalog](https://zipply.my/models). For an existing client, set the base URL to `https://zipply.my/v1`.

[Zipply Cloud](https://zipply.my/guides/zipply-api?utm_source=github&utm_medium=referral&utm_campaign=readme_en) · [Voice](https://zipply.my/guides/voice-coding?utm_source=github&utm_medium=referral&utm_campaign=readme_en) · [Subagents](https://zipply.my/guides/subagents?utm_source=github&utm_medium=referral&utm_campaign=readme_en)

## Your first edit

1. Install [Zipply Desktop](https://zipply.my?utm_source=github&utm_medium=referral&utm_campaign=readme_en), choose a model and open a copy of [examples/first-edit](examples/first-edit). Use Node.js 22 for the tests.
2. Ask the agent “In greeting.mjs, trim the name and use Guest for an empty name. Add a test for a whitespace-only string and run node --test.”
3. Review the diff and the new test in the changes panel. All tests should pass. To reset the example, discard changes to just those two files.

[Telegram](https://zipply.my/guides/telegram-coding-agent?utm_source=github&utm_medium=referral&utm_campaign=readme_en) · [OpenRouter](https://zipply.my/guides/openrouter-coding-agent?utm_source=github&utm_medium=referral&utm_campaign=readme_en) · [MCP](https://zipply.my/guides/mcp?utm_source=github&utm_medium=referral&utm_campaign=readme_en)

[Latest release](https://github.com/AmnesiaCode888/Zipply/releases/latest)

<details>
<summary>Earlier updates</summary>

## What's New in v0.2.2

- Preserve earlier turns when compacting long conversations and restore compacted history correctly.
- Avoid sending raw image data as text in summary requests and show the cause of summary failures.

## What's New in v0.2.1

- **Telegram bot control.** Connect a bot in Settings, pair a Telegram account, and interact with Zipply chats and projects remotely.
- **Streaming reliability.** Keep completed responses when the connection closes after the model's terminal finish reason.

## What's New in v0.2.0

- **Local dictation.** Choose a language and offline speech model. Optional AI editing sends only the transcript to your provider. Press Ctrl+Z to restore the original.
- **MCP & Plugins Workspace.** Connect and manage MCP servers directly in the Plugins section with schema sanitization, tool search, and trust policies.
- **Anthropic Protocol & API Presets.** Native Anthropic Messages API support alongside OpenRouter and OpenAI-compatible endpoints, plus quick API presets.
- **Code Context & Vectorization.** Hybrid BM25 + vector/AST code indexing and retrieval with project memory for faster, token-efficient context lookup.
- **In-App File Viewers & Checkpoints.** Built-in viewers for PDF, DOCX, PPTX, XLSX/CSV, ZIP archives, Jupyter notebooks, audio, SVG, and SQLite, plus workspace checkpoints and message revert.
- **Refreshed UI & Settings.** Clean TypeScript + CSS interface, full-page searchable settings view, appearance themes, live steer, attachment grids, and an in-app update banner.

</details>

## Capabilities

- **Chats and models.** Zipply connects to Zipply Cloud, OpenRouter, Anthropic, or OpenAI-compatible servers. Settings expose primary/fast models, API presets, and protocols.
- **Project work.** The agent reads, searches and edits files, runs commands, asks questions and follows the selected access mode. Built-in web search uses Tavily when a key is configured.
- **Workspace panel.** Browse and preview files, view diagnostics and changes, and use terminal tabs.
- **Local data.** Each chat is stored in its own file. The run journal supports resuming interrupted runs, and provider keys use Electron's `safeStorage`.
- **Deferred tasks and reminders.** Ask in chat, “Remind me to check the build in 30 minutes,” to receive a reminder directly in that chat. Ask the agent to check the build in 30 minutes to schedule a future agent turn. Pending tasks are saved locally and wait until Zipply is open and the chat is idle. Ask in the original chat to list or cancel them.
- **Background sounds.** When another chat is active or the Zipply window is out of focus, reminders and completed replies play distinct short sounds. The exact reminder time appears at the end of its confirmation.

---

## Downloads

Pre-built packages for **Windows** (`.exe` NSIS installer) and **Linux** (`.AppImage`, `.deb`, `.pkg.tar.zst`) are distributed via:

* **Official Website**: [zipply.my](https://zipply.my?utm_source=github&utm_medium=referral&utm_campaign=readme_en)
* **GitHub Releases**: [github.com/AmnesiaCode888/Zipply/releases](https://github.com/AmnesiaCode888/Zipply/releases)

> [!NOTE]
> Previous `v0.5.0-beta` builds from the earlier codebase are marked as pre-releases on the [Releases](https://github.com/AmnesiaCode888/Zipply/releases) page.

---

## Desktop updates

Installed Windows builds and writable AppImages can apply verified updates on quit. Debian packages open in the system installer. Other Linux package formats and portable Windows builds can use the release page. Release notes support Markdown in “What's new” and Settings.

On macOS, the installed app and its update ZIP must be signed with a compatible Developer ID identity. To publish macOS builds from the release workflow, configure `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` as repository secrets. The workflow retains an unsigned test artifact when signing is unavailable. Use the notarized DMG for a first install.

## Development & Build

### Prerequisites
* **Node.js** 22.x
* **npm** >= 9.0.0
* **Git**

### Quickstart
```bash
# Clone the repository
git clone https://github.com/AmnesiaCode888/Zipply.git
cd Zipply

# Install dependencies and start in development mode
npm ci
npm run dev
```

### Build Scripts
```bash
npm run typecheck       # TypeScript checks (Node + Web)
npm run build           # Typecheck and bundle Main, Preload, and Renderer
npm run start           # Preview the built Electron app
```

### Verification & Tests
```bash
npm test                # Run unit and integration test suites
npm run test:e2e        # Build app and run Playwright E2E tests
```

---

## Community & Contacts

* **Website**: [zipply.my](https://zipply.my?utm_source=github&utm_medium=referral&utm_campaign=readme_en)
* **Telegram**: [@zipplyai](https://t.me/zipplyai)
* **Email**: [support@zipply.my](mailto:support@zipply.my)

---

## License

This project is distributed under the **Business Source License 1.1 (BSL 1.1)** (see [LICENSE](LICENSE)):
* **Non-Commercial & Evaluation Use**: Free for personal, academic, and evaluation purposes.
* **Commercial Use**: Production, SaaS, or commercial deployment requires a commercial license from the author (`support@zipply.my` / [@zipplyai](https://t.me/zipplyai)).

### OCR for scanned PDFs

Choose a page and language in the PDF preview and start text recognition. Zipply runs Tesseract locally from PATH. Install the rus and eng language packs for Russian and English, then restart Zipply. Each page has a 30-second limit. You can search or copy recognized text until you close the preview. Paste the text into a message to share it with the agent.

### Export saved chats

Open System and data and choose Export ZIP. The archive includes saved chats and available attachments. If any files are unavailable, Zipply lists them and asks for confirmation. Partial archives use format version 2. Complete archives retain version 1.
