<div align="center">

  <p>
    <strong>English</strong> &nbsp;|&nbsp; <a href="README.ru.md">Русский</a>
  </p>

  <img src="resources/icon.png" width="108" height="108" alt="Zipply Logo" />

  # Zipply

  **Desktop AI coding agent for Windows and Linux**

  [![Website](https://img.shields.io/badge/Website-zipply.my-2563EB?style=flat-square&logo=googlechrome&logoColor=white)](https://zipply.my?utm_source=github&utm_medium=referral&utm_campaign=readme_en)
  [![Version](https://img.shields.io/github/v/release/AmnesiaCode888/Zipply?color=1E293B&style=flat-square&logo=github&logoColor=white)](https://github.com/AmnesiaCode888/Zipply/releases)
  [![Telegram](https://img.shields.io/badge/Telegram-@zipplyai-229ED9?style=flat-square&logo=telegram&logoColor=white)](https://t.me/zipplyai)
  [![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
  [![Electron](https://img.shields.io/badge/Electron-33-1E293B?style=flat-square&logo=electron&logoColor=white)](https://www.electronjs.org/)

  <p>
    Open a project folder, ask the agent to edit a file and review the diff line by line.<br/>Run tests in the terminal, connect OpenRouter and manage tasks from Telegram.
  </p>

  <p>
    <a href="https://zipply.my?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme_en">
      <img src="https://img.shields.io/badge/Download_at-zipply.my-2563EB?style=for-the-badge&logo=windows&logoColor=white" alt="Download at zipply.my" />
    </a>
    &nbsp;
    <a href="https://github.com/AmnesiaCode888/Zipply/releases">
      <img src="https://img.shields.io/badge/GitHub-Releases-1E293B?style=for-the-badge&logo=github&logoColor=white" alt="GitHub Releases" />
    </a>
  </p>

</div>

---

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
* **Node.js** >= 18.0.0
* **npm** >= 9.0.0
* **Git**

### Quickstart
```bash
# Clone the repository
git clone https://github.com/AmnesiaCode888/Zipply.git
cd Zipply

# Install dependencies and start in development mode
npm install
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
