# GIF Studio

Make GIFs with real control: pixel art, clean loops and a target file size. Runs on your own computer with ffmpeg.

![GIF Studio](shot.webp)

- **Sources:** a video, a set of images, or a screen recording.
- **Pixel-art scaling** in whole numbers, so nothing blurs.
- **Trim, crop, speed, captions and boomerang loops**, with a live preview of the real GIF and its size.
- **Target size:** set a maximum in KB and it adjusts the settings to get there, or tells you if it can't.
- **Output:** GIF, MP4 or WebM.

## Run it

You need [Node.js](https://nodejs.org) and ffmpeg (`brew install ffmpeg`). There are no npm packages to install.

```sh
node server.js
```

Then open http://127.0.0.1:8800. The server only listens on your own machine, and exports are saved in `output/`.

Optional: `brew install gifski gifsicle` adds a higher-quality encoder and extra compression.

MIT licence.
