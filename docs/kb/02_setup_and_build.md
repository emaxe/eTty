# Настройка окружения и сборка нативных модулей

## Необходимые инструменты

- Node.js (версия 22.12+, совместимая с Electron)
- npm или yarn
- Системные зависимости для сборки нативных модулей:
  - **Windows**: Visual Studio Build Tools (с C++), Python 3.x
  - **macOS**: Xcode Command Line Tools
  - **Linux**: `build-essential`, `python3`, `make`, `g++`

## Инициализация проекта

```bash
mkdir my-terminal-app
cd my-terminal-app
npm init -y
npm install electron @xterm/xterm @xterm/addon-fit @xterm/addon-webgl @xterm/addon-search
npm install node-pty
```

## Проблема: `node-pty` собран для Node.js, а не для Electron

Решение: пересобрать модуль под версию Electron.

```bash
npm install --save-dev @electron/rebuild
node scripts/rebuild-electron.mjs
```

Или автоматически через `postinstall` скрипт в `package.json`:

```json
"scripts": {
  "postinstall": "install-electron && node scripts/rebuild-electron.mjs && node scripts/build-native.mjs"
}
```

## Проверка совместимости версий

- Electron использует свою встроенную версию Node.js. Узнать её: `process.versions.node` в консоли Electron.
- `node-pty` должен быть совместим с этой версией. `electron-rebuild` решает проблему.

## Конфигурация Webpack / Vite (опционально)

Если используете сборщик, настройте обработку нативных модулей:

```javascript
// webpack.config.js
module.exports = {
  externals: {
    'node-pty': 'commonjs node-pty' // не бандлить нативный модуль
  }
};
```

## Запуск приложения в dev режиме

```bash
npx electron .
```

## Ссылки

- [electron-rebuild на GitHub](https://github.com/electron/electron-rebuild)
- [node-pty installation notes](https://github.com/microsoft/node-pty#installation)
- [Electron + node-pty boilerplate](https://github.com/microsoft/node-pty/tree/main/examples/electron)

## Проверка перехода на Electron 45

Сборка требует Node.js 22.12+ (рекомендуемая версия в `.nvmrc`). macOS: Ventura 13.0 или новее, Intel x64 или Apple Silicon arm64. Для Linux/Windows используются 64-битные сборки.

```bash
npm ci
npm run build
npm run smoke:electron
npm run dist
```

Smoke-проверка запускает настоящий Electron с временным профилем, проверяет окно eTty, preload, терминал на node-pty и загрузку N-API модуля тачпада на Mac. Физическое действие двухпальцевого жеста и восстановление после сна проверяются вручную. На macOS результат сборки можно проверить с помощью `hdiutil verify`, `codesign --verify --deep --strict`, `file` и `lipo -archs`.
