# Yandex Music Provider · Провайдер Яндекс.Музыка

Контент-провайдер для [Яндекс.Музыки](https://music.yandex.ru), реализованный как плагин для приложения [Izum-Music](https://github.com/izum-vinipuhov/Izum-Music). Позволяет авторизоваться в Yandex Music и использовать Izum-Music как полноценный клиент: главная лента, поиск, альбомы, артисты, плейлисты, история, радио и стриминг.

Плагин построен на базе библиотеки [MarshalX/yandex-music-api](https://github.com/MarshalX/yandex-music-api).

> **RU** ниже. English version → [English](#english).

---

## Возможности

- 🔐 Авторизация по OAuth-токену Яндекс
- 🏠 Главная лента (`home`) и рекомендации
- 🔎 Поиск (`search`) по трекам, альбомам, артистам и плейлистам
- 💿 Альбомы (`album`), 🎤 артисты (`artist`), 📃 плейлисты (`playlist`)
- 🕓 История прослушивания (`history`) и медиатека (`library`)
- 📻 Радио и волна (`radio`, `radioSettings`)
- 📝 Тексты песен (`lyrics`)
- ▶️ Потоковое воспроизведение (`stream`)
- 👍 Лайки/дизлайки треков, артистов, альбомов (`like`, `dislike`, `artistLike`, `albumLike`, `likeStatus`)
- ✏️ Редактирование и подписка на плейлисты (`playlistEdit`, `playlistFollow`, `playlistDescription`, `playlistLibraryOrder`, `playlistCollaborativeJoin`, `playlistRecommendations`, `playlistMutationDiff`)
- 🔗 Разрешение ссылок (`linkResolve`), 📤 шеринг (`share`, `shareFile`)

## Требования

- **Активная подписка** Яндекс.Плюс / Яндекс.Музыка
- **OAuth-токен** Яндекс
- Приложение Izum-Music версии **≥ 0.1.2** (`minAppVersion`)

## Установка

1. Откройте Izum-Music → **Плагины** → **Магазин плагинов**.
2. Найдите **«Провайдер Яндекс.Музыка»** и установите.
3. Откройте плагин и войдите с помощью OAuth-токена (см. ниже).

## Авторизация

Плагин использует OAuth-токен Яндекс. Получить токен можно одним из способов:

- через официальную страницу выдачи токена Яндекс (OAuth),
- либо инструментами из [yandex-music-api](https://github.com/MarshalX/yandex-music-api) (см. `examples/device_auth.py`).

Токен хранится в **защищённом хранилище** приложения (`storage.secure = true`) и не передаётся третьим лицам.

## Структура плагина

| Файл / каталог | Назначение |
| --- | --- |
| `manifest.json` | Метаданные, права доступа, capabilities провайдера |
| `index.html` | UI-окно плагина (авторизация, настройки) |
| `background.js` | Фоновый worker: запросы к API, стриминг, синхронизация |
| `locales/*.json` | Локализации: `en`, `ru`, `uk`, `uz`, `kk`, `hy`, `us` |
| `yandex-music-api/` | Встроенная библиотека [MarshalX/yandex-music-api](https://github.com/MarshalX/yandex-music-api) |
| `icon.webp` | Иконка плагина |
| `versions.json` | Версии и совместимость |

## Права доступа (permissions)

- `provider`, `network`, `background`
- `storage.secure` — безопасное хранение токена
- `modals`: `alert`, `confirm`, `form`
- `notifications`
- `system`: `openLinks`, `clipboard`

## Замечания

- Требуется активная подписка — без неё стриминг недоступен.
- Соблюдайте [Условия использования Яндекс.Музыки](https://yandex.ru/legal/music_termsofuse/). Плагин предназначен для личного использования владельцем аккаунта.

---

## English

Content provider for [Yandex Music](https://music.yandex.ru) implemented as a plugin for the [Izum-Music](https://github.com/izum-vinipuhov/Izum-Music) app. Lets you authenticate with Yandex Music and use Izum-Music as a full-featured client: home feed, search, albums, artists, playlists, history, radio and streaming.

Built on top of [MarshalX/yandex-music-api](https://github.com/MarshalX/yandex-music-api).

### Features

Home, search, albums, artists, playlists, history, library, radio, lyrics, streaming, likes/dislikes (tracks/artists/albums), playlist editing & following, link resolving, sharing. See the full `capabilities` list in `manifest.json`.

### Requirements

- Active **Yandex Plus / Yandex Music** subscription
- Yandex **OAuth token**
- Izum-Music **≥ 0.1.2** (`minAppVersion`)

### Install

1. Izum-Music → **Plugins** → **Plugin Store**.
2. Find **"Yandex Music Provider"** and install.
3. Open the plugin and sign in with your OAuth token.

### Authentication

Uses a Yandex OAuth token (obtain via Yandex OAuth page or `yandex-music-api` examples such as `examples/device_auth.py`). The token is kept in the app's **secure storage** (`storage.secure = true`).

### Notes

- An active subscription is required for streaming.
- Comply with [Yandex Music Terms of Use](https://yandex.ru/legal/music_termsofuse/). For personal use by the account owner only.

---

**Author:** Izum Music Plugins · **Version:** 0.1.0 · **Plugin ID:** `com.izum.vinipuhov.music.example.ya.api`