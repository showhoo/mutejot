<p align="center"><img src="extension/icons/icon-128.png" width="96" alt="MuteJot"></p>

<h1 align="center">MuteJot (默记)</h1>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <b><a href="README.ja.md">日本語</a></b> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.es.md">Español</a></p>

> **会議にボットを参加させず、ライブ字幕をローカルに静かに保存して、ワンクリックで分かりやすい議事録とアクション項目に整理します — 100% お使いの PC 内で完結。**

**MuteJot** (`mutejot@isot.si`) は、**Google Meet**・**Microsoft Teams Web**・**Zoom Web** に対応したローカル完結型の Manifest V3 ブラウザ拡張機能です（**Firefox 140+** デスクトップ / Android `142+` および **Chrome / Edge 120+** 対応）。会議の標準字幕（CC）をオンにするだけで、発話者ごとの整理・オフライン要約・Word / Markdown / SRT / PDF 出力までクラウド送信ゼロで完結します。

<p align="center"><b><a href="https://microsoftedge.microsoft.com/addons/detail/eimgmdeokmoiabeelmekhhiggelpglom">Microsoft Edge でインストール</a></b> · <a href="https://isot.si/mutejot/">ホームページ</a> · <a href="https://isot.si/mutejot/privacy/">プライバシーポリシー</a> · <a href="BUILD.md">ビルドガイド</a> · <a href="LICENSE">ライセンス</a></p>

---

## 主な機能

- **ボット不要・完全に静か**：会議室に録画ボットが入室したりチャットへ通知されることはありません。表示されたライブ字幕を話者別に自動統合します。
- **API キー不要の 100% オフライン要約**：ネットワーク接続なしで、決定事項・アクション項目・ハイライト・未解決の質問・発話割合テーブルをワンクリックで自動抽出します。
- **任意の BYOK AI ＆ ローカル Ollama 対応**：必要に応じて自身の **OpenAI**（互換 API 含む）・**Anthropic Claude**・**Google Gemini**・ローカル **Ollama** へブラウザから直接接続可能。6 種類のテンプレートを搭載し、API キーは端末ローカルにのみ保存されます。
- **5 種類の完全オフライン出力**：Markdown（`.md` / ワンクリックコピー）、ネイティブ Word（`.docx`）、`.srt` / `.vtt` 字幕、検索・フィルター付き単一 HTML / A4 印刷 PDF、安全な `.mutejot.json` バックアップ。
- **5 秒でオフライン体験**：Meeting Vault の「Load Demo」や `.srt` / `.vtt` / `.txt` のインポートですぐに動作を確認できます。

---

## ソースからのビルド

```bash
npm install
npm run check
```

## ライセンス

- [MIT License](LICENSE) © 2026 [showhoo](https://github.com/showhoo)

<p>
  <a href="https://isot.si/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://isot.si/assets/brand/badge-maintained-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://isot.si/assets/brand/badge-maintained-light.svg">
      <img alt="Powered by isot.si" src="https://isot.si/assets/brand/badge-maintained-dark.svg" height="28">
    </picture>
  </a>
</p>
