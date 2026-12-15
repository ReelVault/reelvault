<div align="center">

<img src=".github/assets/banner.png" alt="ReelVault — your media, on your hardware" width="1200">

# ReelVault

### Your own streaming service, made from the movies and shows you already have.

No subscription. No ads. Your files stay at home.

[![Install](https://img.shields.io/badge/⬇_Install-00E676?style=for-the-badge)](#install)
[![Get the Android app](https://img.shields.io/badge/📱_Android_app-00E676?style=for-the-badge)](https://github.com/ReelVault/app/releases/latest)
[![Read the guide](https://img.shields.io/badge/📖_Guide-00E676?style=for-the-badge)](https://reelvault.org/guide/introduction)

[![Latest release](https://img.shields.io/github/v/release/ReelVault/reelvault?color=00E676)](https://github.com/ReelVault/reelvault/releases/latest)
[![CI](https://github.com/ReelVault/reelvault/actions/workflows/ci.yml/badge.svg)](https://github.com/ReelVault/reelvault/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

<br>

<img src="https://reelvault.org/screenshots/dashboard.webp" alt="The ReelVault home screen with a featured movie and a Watch now button" width="900">

</div>

## What is it?

ReelVault is a program you run on your own computer. You show it the folders with your movies and TV shows, and it turns them into a tidy library that you watch in a web browser, on a phone or on an Android TV.

**You need three things:** a computer that stays on, your video files, and a few minutes.

| You want to…                       | Start here                                    |
| ---------------------------------- | --------------------------------------------- |
| Try it on your own PC              | [Install](#install)                           |
| Run it on a NAS or home server     | [Docker install](#docker--nas)                |
| Watch on a phone or TV             | [Watch anywhere](#watch-anywhere)             |
| Fix a problem                      | [Questions people ask](#questions-people-ask) |
| Write a plugin or work on the code | [For developers](#for-developers)             |

## What you get

- 🎬 **A real library.** Posters, descriptions, ratings, search and filters.
- ⏯️ **Picks up where you stopped.** Start on the TV, finish on your phone.
- 👨‍👩‍👧 **A profile for everyone.** Each person has their own list and progress. Add a PIN, or set up a kids profile.
- ✨ **Plays almost anything.** Your file is sent untouched when the device can play it. If it can't, ReelVault converts it while you watch.
- 💬 **Subtitles and audio tracks.** Subtitle files next to your videos are found automatically.
- 🧩 **Extras when you want them.** Skip intros, watch trailers, let the family request titles. These are [plugins](#plugins).
- 🔒 **Private.** Your files and watch history stay on your computer.

<table>
<tr>
<td width="50%"><img src="https://reelvault.org/screenshots/movies-grid.png" alt="The movie library as a grid of posters"></td>
<td width="50%"><img src="https://reelvault.org/screenshots/details-the-martian.png" alt="A movie page with its poster, description and Watch button"></td>
</tr>
<tr>
<td align="center"><em>Your library</em></td>
<td align="center"><em>Everything about a title</em></td>
</tr>
<tr>
<td><img src="https://reelvault.org/screenshots/player.png" alt="The video player with its timeline and controls"></td>
<td><img src="https://reelvault.org/screenshots/admin-libraries.png" alt="The admin page listing a movie library and a series library"></td>
</tr>
<tr>
<td align="center"><em>The player</em></td>
<td align="center"><em>Choosing your folders</em></td>
</tr>
</table>

## Install

Pick the line that matches your computer.

### Windows

1. Open **PowerShell** (press the Windows key, type `PowerShell`, press Enter).
2. Paste this and press Enter:

   ```powershell
   irm https://raw.githubusercontent.com/ReelVault/installer/main/install/install.ps1 | iex
   ```

3. Open **ReelVault** from the Start Menu.
4. Go to **http://localhost:3030** in your browser.

### Linux

```bash
curl -fsSL https://raw.githubusercontent.com/ReelVault/installer/main/install/install.sh | bash
```

Then open **http://localhost:3030**.

### Docker / NAS

```bash
mkdir reelvault && cd reelvault
curl -fsSLO https://raw.githubusercontent.com/ReelVault/installer/main/docker-compose.yml
```

Open `docker-compose.yml` and remove the `#` in front of two lines:

```yaml
      - /srv/media:/media:ro          # change /srv/media to your video folder
      SETUP_TOKEN_ENABLED: "true"     # protects the first sign-up with a code
```

Start it, then read your setup code:

```bash
docker compose up -d
docker compose exec server grep SETUP_TOKEN /data/secrets.env
```

Open **http://localhost:3030** (or `http://<your-server-address>:3030`) and enter the code when asked.

> [!TIP]
> Want to choose a port or folder, or install without internet? See all the options in the [installer](https://github.com/ReelVault/installer#readme).

## Your first five minutes

1. **Create your account.** The setup screen opens on its own. There is no email recovery, so keep the password safe.
2. **Add posters and descriptions.** Go to **Admin → Plugins**, install **TMDB Metadata Provider** and paste a [free TMDB key](https://www.themoviedb.org/settings/api).
3. **Add your videos.** Go to **Admin → Libraries → Add library**. Make one for movies and one for TV shows.
4. **Press Scan library** and watch your titles appear.

> [!TIP]
> Good file names matter. `Interstellar (2014).mkv` and `Show Name S01E02.mkv` work best. [Naming guide](https://reelvault.org/guide/naming-your-media)

## Watch anywhere

By default, only the computer running ReelVault can open it. **To watch from other devices at home**, install with network access (Docker already has it):

```bash
curl -fsSL https://raw.githubusercontent.com/ReelVault/installer/main/install/install.sh | bash -s -- --remote
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/ReelVault/installer/main/install/install.ps1))) -Remote
```

Then open `http://<address-of-that-computer>:3030` on your other device.

| Device                   | How                                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| Computer, tablet, iPhone | Open the address in your browser. On a phone you can add it to the home screen.                |
| Android phone            | Download the [app](https://github.com/ReelVault/app/releases/latest) (`ReelVault-….apk`)       |
| Android TV               | Download the [TV app](https://github.com/ReelVault/app/releases/latest) (`ReelVault-TV-….apk`) |

> [!WARNING]
> Watching away from home? Use a VPN such as [Tailscale](https://tailscale.com). Read [Remote access](https://reelvault.org/guide/remote-access) before you open ReelVault to the internet.

## Plugins

Install them in **Admin → Plugins**. No restart needed.

| Plugin                      | What it does                                         |
| --------------------------- | ---------------------------------------------------- |
| TMDB, OMDb                  | Posters, descriptions and ratings                    |
| Community Markers           | Skip intros, recaps and credits                      |
| Trailers, Cinemamode        | Watch trailers, or play some before the movie        |
| Media Requests, Bug Reports | Let others ask for titles and report problems        |
| Webhooks, Notify Webhook    | Send alerts to Discord, Telegram or your own service |

> [!CAUTION]
> A plugin runs inside your server and can access it. Install only plugins you trust.

[See all official plugins →](https://github.com/ReelVault/plugins)

## Questions people ask

<details>
<summary><b>Is it free?</b></summary>

Yes. ReelVault is free, open-source software under GPL-3.0.

</details>

<details>
<summary><b>Do I need a powerful computer?</b></summary>

Not if your devices can play your files as they are. Converting video takes more power, and a graphics card helps a lot. See [Transcoding and hardware](https://reelvault.org/guide/transcoding).

</details>

<details>
<summary><b>Does it change my video files?</b></summary>

No, not by default. Its information goes into its own database.

</details>

<details>
<summary><b>Does it work without internet?</b></summary>

Playing your own files does. Downloading posters and descriptions needs internet.

</details>

<details>
<summary><b>How do I update?</b></summary>

Use **Admin → Updates**. With Docker, run `docker compose pull && docker compose up -d`. [Backups and updates](https://reelvault.org/guide/maintenance)

</details>

<details>
<summary><b>I forgot the administrator password.</b></summary>

There is an offline reset you run on the server. [Lost password](https://reelvault.org/guide/users-and-profiles#lost-password)

</details>

<details>
<summary><b>Something is broken.</b></summary>

Check [Troubleshooting](https://reelvault.org/guide/troubleshooting). Still stuck? [Open an issue](https://github.com/ReelVault/reelvault/issues) and attach the log file from **Admin → Logs**.

</details>

## For developers

This repository is the **server**. It is built with Bun, Elysia and SQLite.

<details>
<summary><b>Run it from source</b></summary>

You need [Bun](https://bun.sh) 1.4.5 or newer, plus `ffmpeg` and `ffprobe` on your `PATH`.

```bash
git clone https://github.com/ReelVault/reelvault.git
cd reelvault
bun install
bun dev        # API on http://localhost:3030
```

This runs the API only. The web app lives in [ReelVault/website](https://github.com/ReelVault/website). To serve it from the same port, set `APP_WEB_DIST` to its production build.

</details>

<details>
<summary><b>Configuration</b></summary>

Most settings are in the admin panel. Without a `.env` file the server uses port 3030, keeps data in `./data` and generates its secrets on first start. Copy `.env.example` to `.env` to change that.

| Variable              | Default     | What it does                                                                     |
| --------------------- | ----------- | -------------------------------------------------------------------------------- |
| `APP_PORT`            | `3030`      | HTTP port                                                                        |
| `APP_HOST`            | `127.0.0.1` | Set to `0.0.0.0` to reach the server from other devices                          |
| `ROOT_DIR`            | `./data`    | Database, images, plugins, logs and secrets                                      |
| `APP_PUBLIC_URL`      | none        | Public address, used for links and sign-in if you use a domain                   |
| `SETUP_TOKEN_ENABLED` | `false`     | Ask for a one-time code at first-run setup. Needed to set up from another device |

The full list is in the [configuration guide](https://reelvault.org/guide/configuration).

The apps find the server on your network through UDP port `7878` (the `discovery.port` setting). In a container, publish `7878/udp` or use host networking.

</details>

<details>
<summary><b>Commands</b></summary>

```bash
bun run dev               # watch mode
bun run test              # tests
bun run lint              # all static checks
bun run db:migrate        # apply database migrations
bun run benchmark         # list the benchmark suites
bunx lefthook install     # git hooks
```

</details>

<details>
<summary><b>Where things are</b></summary>

| Folder                      | What is inside                                                      |
| --------------------------- | ------------------------------------------------------------------- |
| `src/index.ts`              | Start-up, the HTTP app and shutdown order                           |
| `src/api/`                  | HTTP routes, middleware and schemas                                 |
| `src/services/`             | What the server does, one folder per feature                        |
| `src/repositories/`         | Database access                                                     |
| `src/modules/`              | Engines: streaming, scanner, images, subtitles, downloads and so on |
| `src/plugins/`              | Plugin runtime                                                      |
| `src/workers/`              | Background jobs                                                     |
| `src/system/`               | Runtime supervisors and plugin extension points                     |
| `src/integrations/`         | ffmpeg, database, auth and other external pieces                    |
| `src/config/`, `src/utils/` | Settings and helpers                                                |

A request goes `api/` → `services/` → `repositories/`. Tests sit next to the file they cover. More: [architecture](docs/architecture.md) and [AGENTS.md](AGENTS.md).

</details>

| Repository                                                      | What it is                       |
| --------------------------------------------------------------- | -------------------------------- |
| [reelvault](https://github.com/ReelVault/reelvault)             | The server (you are here)        |
| [website](https://github.com/ReelVault/website)                 | Web app                          |
| [app](https://github.com/ReelVault/app)                         | Android phone and TV app         |
| [installer](https://github.com/ReelVault/installer)             | Installers and Docker setup      |
| [plugins](https://github.com/ReelVault/plugins)                 | Official plugins                 |
| [plugin-template](https://github.com/ReelVault/plugin-template) | Start your own plugin            |
| [sdk](https://github.com/ReelVault/sdk)                         | TypeScript SDK, `@reelvault/sdk` |
| [reelvault.org](https://github.com/ReelVault/reelvault.org)     | Documentation site               |

Contributions are welcome: read [CONTRIBUTING.md](https://github.com/ReelVault/.github/blob/main/CONTRIBUTING.md). Found a security problem? [Report it privately](https://github.com/ReelVault/.github/blob/main/SECURITY.md).

## License

GPL-3.0-only. See [LICENSE](LICENSE).
