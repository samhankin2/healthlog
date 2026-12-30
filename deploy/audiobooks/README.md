# Audiobooks on the phone and the Garmin Forerunner 745

**Audiobookshelf** on this box holds the books, the chapter editor and your
position. Your M4B files are kept whole.

Nothing here is part of the HealthLog app, and `healthlog-deploy` ignores it.

**Not built yet: the watch.** The Connect IQ app Audiobooks Green lists the 745
and works with Audiobookshelf, but it shows no chapters for an M4B, and it sends
your position through its developer's server. An add-on for this box that fixes
both is planned. Until then, don't enter your login in the watch app.

## 1. Install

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
- **Fixing chapters:** open the book, then edit its chapters. This changes the
  library's list, not your file.

## 3. Listen on the phone

Open the address in the phone's browser and sign in. An Audiobookshelf app from
the App Store should work too (untested): give it the same address and login.

## Operations

| Task | Command (on the box) |
| --- | --- |
| Logs | `sudo docker logs --tail 80 audiobookshelf` |
| Memory use | `sudo docker stats --no-stream` |
| Stop / start | `sudo docker stop audiobookshelf` / `sudo docker start audiobookshelf` |
| Remove | `sudo docker compose --project-directory /opt/audiobooks down`, delete the `books.` block from `/etc/caddy/Caddyfile`, `sudo systemctl restart caddy` |

Removing it leaves the books in `/srv/audiobooks` and your chapters and
positions in `/var/lib/audiobookshelf`. Neither is backed up off the box.

Audiobookshelf is pinned to 2.39.0: 3.x is a new major release, untested here.
