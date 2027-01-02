<p align="center"><img src="extension/icons/icon-128.png" width="96" alt="MuteJot"></p>

<h1 align="center">MuteJot (默记)</h1>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <b><a href="README.ko.md">한국어</a></b> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.es.md">Español</a></p>

> **회의에 봇이 들어오지 않습니다. 실시간 회의 자막을 내 컴퓨터에 조용히 저장하고, 클릭 한 번으로 깔끔한 요약과 할 일 목록으로 정리하세요 — 100% 로컬 동작.**

**MuteJot** (`mutejot@isot.si`)은 **Google Meet**, **Microsoft Teams 웹**, **Zoom 웹**을 지원하는 프라이버시 우선 Manifest V3 브라우저 확장 프로그램입니다 (**Firefox 140+** 데스크톱 & Android `142+`, **Chrome / Edge 120+**). 회의에서 기본 자막(CC)만 켜면 외부 클라우드 업로드 없이 발화자별 자막 정리, 오프라인 요약, Word / Markdown / SRT / PDF 내보내기를 바로 이용할 수 있습니다.

<p align="center"><b><a href="https://microsoftedge.microsoft.com/addons/detail/eimgmdeokmoiabeelmekhhiggelpglom">Microsoft Edge에 설치</a></b> · <a href="https://isot.si/mutejot/">홈페이지</a> · <a href="https://isot.si/mutejot/privacy/">개인정보처리방침</a> · <a href="BUILD.md">빌드 가이드</a> · <a href="LICENSE">라이선스</a></p>

---

## 주요 기능

- **봇 없는 조용한 기록**: 회의 참가자 목록에 녹화 봇이 나타나지 않습니다. 실시간으로 갱신되는 자막을 발화자별로 깔끔하게 병합합니다.
- **API 키 없는 100% 오프라인 즉시 요약**: 결정 사항, 담당자별 할 일, 중요 표시, 질문, 발화자 비중 표를 네트워크 없이 즉시 생성합니다.
- **선택형 BYOK AI 및 로컬 Ollama 연동**: 원할 경우 자신의 **OpenAI**(호환 API 포함), **Anthropic Claude**, **Google Gemini**, 로컬 **Ollama**에 브라우저에서 직접 연결할 수 있습니다. API 키는 브라우저 로컬에만 저장되며 절대 내보내지지 않습니다.
- **5가지 오프라인 내보내기**: Markdown(`.md` + 원클릭 복사), 네이티브 Word(`.docx`), `.srt`/`.vtt` 자막, 대화형 단일 HTML / A4 인쇄 PDF, `.mutejot.json` 백업.

---

## 소스에서 빌드

```bash
npm install
npm run check
```

## 라이선스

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
