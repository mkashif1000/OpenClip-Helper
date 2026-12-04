# OpenClip Helper

A small free Windows app that lets [OpenClip](https://github.com/mkashif1000/OpenClip) import videos from YouTube, TikTok and Instagram links. A web page can't download those by itself; the helper does it on your own computer with [yt-dlp](https://github.com/yt-dlp/yt-dlp) and [ffmpeg](https://ffmpeg.org).

**[Download for Windows](https://github.com/mkashif1000/OpenClip-Helper/releases/latest/download/OpenClip-Helper-Setup.exe)**

> **Only download videos you own or have permission to use.** Downloading other people's videos can break the terms of the site they're on (YouTube, TikTok, Instagram…) and copyright law. You are responsible for what you download.

## How it works

1. Install it once (you can tick **Create a desktop shortcut** during setup). On first start it gets yt-dlp and ffmpeg (about 110 MB, from GitHub), then waits in the tray and starts with Windows. You can close its window: it keeps running in the background, and you quit it from the tray icon.
2. Paste a link in OpenClip. The site asks the helper for the qualities and subtitles, the helper downloads, OpenClip shows the progress and the video comes into your project. You never have to open the app.
3. If the helper isn't running, OpenClip offers to start it (`openclip://` link).

The site talks to the helper on `http://127.0.0.1:5199`. Only the OpenClip website and pages on this computer can use it; a website can never choose where files are saved.

## In the app

- **Download a video:** paste a link, pick the quality (Best up to 4K, a height, or audio only as MP3), subtitles (.srt, any language the video has) and the folder.
- **Downloads:** progress, speed and time left for downloads started in the app or from OpenClip; Cancel and Show in folder.
- **Settings:** download folder, keep a copy of videos sent to OpenClip, default quality, subtitles and their language, YouTube's automatic captions (cleaned of their repeated lines), start with Windows, keep yt-dlp up to date.

## Build it yourself

```
npm install
npm start          # run it
npm run dist       # dist/OpenClip-Helper-Setup.exe
```

`OPENCLIP_HELPER_TEST=1 npm start` runs it without registering the `openclip://` link or starting at sign-in.

The installer isn't code-signed, so Windows SmartScreen asks once: **More info → Run anyway**.

## License

MIT
