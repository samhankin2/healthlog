# Audiobooks on the Garmin Forerunner 745

    your files -> Audiobookshelf (this box) -> WatchShelf sidecar (this box) -> watch

- **Audiobookshelf** holds the books, the chapter editor and your position.
- **WatchShelf** is the Connect IQ app that lists the 745. Its sidecar prepares
  the audio for the watch and needs a public HTTPS address.

Nothing here is part of the HealthLog app, and `healthlog-deploy` ignores it.

## 1. Install Audiobookshelf

Open a shell on the box with `scripts/hl ssh`, then:

```bash
git clone --depth 1 -b claude/modest-franklin-8cegzc https://github.com/samhankin2/healthlog.git ~/audiobooks-setup
sudo bash ~/audiobooks-setup/deploy/audiobooks/setup.sh --check   # changes nothing
sudo bash ~/audiobooks-setup/deploy/audiobooks/setup.sh
```

It asks for a username and password, then prints the address
(`https://books.<ip>.sslip.io`). Caddy restarts once, so HealthLog and the other
sites drop for a few seconds.

## 2. Add books

Use **Upload** on the site, or copy a folder from your machine:

```bash
scp -i ~/.ssh/biscuit_arena_oracle -r "Author Name" ubuntu@<ip>:/srv/audiobooks/
```

One folder per book: `/srv/audiobooks/<Author>/<Title>/`. New folders appear
within about 15 seconds.

- **M4B:** the chapters inside the file are used.
- **MP3s:** a folder of numbered files becomes one book, one chapter per file.
  If they show up under a wrong title, it came from the files' tags: edit it.
- **Fixing chapters:** open the book, then edit its chapters. You can rename,
  move, add and remove them.

## 3. WatchShelf

**Read this first: chapters.** WatchShelf (b50) does not show chapters on the
watch. It cuts each book into parts of about 3 minutes, and next/previous moves
one part. Chapters stay visible and editable in Audiobookshelf only.

On the box, after step 1:

```bash
sudo bash ~/audiobooks-setup/deploy/audiobooks/setup.sh watchshelf
```

It prints the WatchShelf URL. `https://watchshelf.<ip>.sslip.io/health` should
say `ok`. Then, with the phone near the watch:

1. In Audiobookshelf: **Settings > API Keys**, create a key for your own user, so
   your position syncs to the right account. Copy it.
2. Install WatchShelf from the Connect IQ Store. On the watch, open it under
   **Music Providers**, choose **Browse library > Use phone (faster)** and leave
   that screen open.
3. On the phone, in the Connect IQ Store app: **Device > My Music > WatchShelf >
   Settings**. Enter the WatchShelf URL and the API key, and save.
4. Pick a book on the watch. Downloads use the watch's own Wi-Fi; if they stall,
   put it on the charger near the router.

Resuming starts at the beginning of the current part, so up to 3 minutes early.
Audio is 64 kbps mono; for better sound, re-run with `WATCH_KBPS=96` after `sudo`
and download the book again.

## Operations

| Task | Command (on the box) |
| --- | --- |
| Logs | `sudo docker logs --tail 80 audiobookshelf` (or `watchshelf`) |
| Memory use | `sudo docker stats --no-stream` |
| Stop / start | `sudo docker stop watchshelf audiobookshelf` / `sudo docker start audiobookshelf watchshelf` |
| Remove | `sudo docker compose --project-directory /opt/audiobooks --profile watchshelf down`, delete the `books.` and `watchshelf.` blocks from `/etc/caddy/Caddyfile`, `sudo systemctl restart caddy` |

Removing it leaves the books in `/srv/audiobooks` and your chapters and
positions in `/var/lib/audiobookshelf`. Neither is backed up off the box.

Audiobookshelf is pinned to 2.39.0: 3.x is a new major release, and WatchShelf
support for it is unconfirmed.
