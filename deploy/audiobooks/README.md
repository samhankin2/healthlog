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

Not scripted yet. Follow the setup guide linked from the app's store page
(https://apps.garmin.com/apps/14a4eff3-edc2-4980-b317-c29baa0ba179). Bind the
sidecar to 127.0.0.1, then give it an address with:

```bash
sudo bash ~/audiobooks-setup/deploy/audiobooks/setup.sh site watchshelf <port>
```

## Operations

| Task | Command (on the box) |
| --- | --- |
| Logs | `sudo docker logs --tail 80 audiobookshelf` |
| Memory use | `sudo docker stats --no-stream` |
| Stop / start | `sudo docker stop audiobookshelf` / `sudo docker start audiobookshelf` |
| Remove | `sudo docker compose --project-directory /opt/audiobooks down`, delete the `books.` block from `/etc/caddy/Caddyfile`, `sudo systemctl restart caddy` |

Removing it leaves the books in `/srv/audiobooks` and your chapters and
positions in `/var/lib/audiobookshelf`. Neither is backed up off the box.

Audiobookshelf is pinned to 2.39.0: 3.x is a new major release, and WatchShelf
support for it is unconfirmed.
