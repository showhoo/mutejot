<p align="center"><img src="extension/icons/icon-128.png" width="96" alt="MuteJot"></p>

<h1 align="center">MuteJot (默记)</h1>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <b><a href="README.es.md">Español</a></b></p>

> **Ningún bot entra en tu reunión. Guarda discretamente los subtítulos en vivo en tu equipo y conviértelos en resúmenes claros y tareas en un clic — 100 % en local.**

**MuteJot** (`mutejot@isot.si`) es una extensión Manifest V3 privada para **Firefox 140+** (escritorio y Android `142+`) y **Chrome / Edge 120+**. Activa los subtítulos nativos (CC) en **Google Meet**, **Microsoft Teams Web** o **Zoom Web** y obtén minutas estructuradas, seguimiento de tareas y exportaciones gratuitas sin subir tus reuniones a la nube.

<p align="center"><b><a href="https://microsoftedge.microsoft.com/addons/detail/eimgmdeokmoiabeelmekhhiggelpglom">Instalar en Microsoft Edge</a></b> · <a href="https://isot.si/mutejot/">Sitio web</a> · <a href="https://isot.si/mutejot/privacy/">Privacidad</a> · <a href="BUILD.md">Guía de compilación</a> · <a href="LICENSE">Licencia</a></p>

---

## Ventajas principales

- **Sin bots incómodos**: Nadie ve un bot de grabación en la llamada. Los subtítulos en vivo se fusionan limpiamente por participante.
- **Resúmenes instantáneos 100 % sin conexión (sin clave API)**: Extrae decisiones, acciones pendientes, destacados, preguntas abiertas y reparto de participación sin salir de tu equipo.
- **IA BYOK opcional y Ollama local**: Conecta directamente tu propia clave de **OpenAI** (o APIs compatibles), **Anthropic Claude**, **Google Gemini** u **Ollama** local, sin servidores intermediarios.
- **Cinco formatos de exportación sin conexión**: Markdown (`.md`), Word nativo (`.docx`), subtítulos `.srt` / `.vtt`, HTML interactivo / PDF A4 imprimible y respaldos `.mutejot.json`.

---

## Compilar desde el código fuente

```bash
npm install
npm run check
```

## Licencia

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
