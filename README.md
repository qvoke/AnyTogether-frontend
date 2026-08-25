# AnyTogether Frontend

This repository contains the public static client and browser extension.

## Local development

```bash
npm install
npm run dev
```

The local client uses `http://127.0.0.1:8787` for the backend automatically. A separate backend can be selected with `?api=http://localhost:8787`.

## Production build

```bash
npm run build
```

The generated `dist` directory can be published by GitHub Pages or another static host.
