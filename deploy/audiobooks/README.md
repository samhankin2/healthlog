# Audiobooks on the phone and the Garmin Forerunner 745

    your M4B / MP3 files -> Audiobookshelf -> browser or phone
                                 |
                                 +-> watch add-on -> Audiobooks Green on the watch

- **Audiobookshelf** holds the books, the chapters and your position.
- **The watch add-on** (`watch.mjs`) sends a book to the watch chapter by chapter,
  because Garmin's player ignores chapters inside a file. Your files stay whole:
  it can only read them.
- **Audiobooks Green** is the free Connect IQ app. It normally uses a server run
  by its developer; here the add-on does that job, so nothing goes through theirs.

Nothing here is part of the HealthLog app, and `healthlog-deploy` ignores it.

**Not tried on a real 745 yet.** It was tested with a simulated watch. Try one
book before adding your library.

## 1. Install

Open a shell on the box with `scripts/hl ssh`, then:

```bash
git clone --depth 1 -b claude/modest-franklin-8cegzc https://github.com/samhankin2/healthlog.git ~/audiobooks-setup
sudo bash ~/audiobooks-setup/deploy/audiobooks/setup.sh --check   # changes nothing
sudo bash ~/audiobooks-setup/deploy/audiobooks/setup.sh
```

It asks for a username and password, then prints two addresses: `books.` for you
and `watch.` for the watch app. Caddy restarts twice, so HealthLog and the other
sites drop for a few seconds.

To update: `git -C ~/audiobooks-setup pull`, then run the last line again.

## 2. Add books

Use **Upload** on the site, or copy a folder from your machine:

```bash
scp -i ~/.ssh/biscuit_arena_oracle -r "Author Name" ubuntu@<ip>:/srv/audiobooks/
```

One folder per book: `/srv/audiobooks/<Author>/<Title>/`. New folders appear
within about 15 seconds.

- **M4B, or one MP3 with chapters:** the chapters inside the file are used.
- **A folder of MP3s:** one book, one chapter per file. If it shows up under a
  wrong title, that came from the files' tags: edit it on the site.
- **No chapters:** the watch gets the whole book as one track. Add chapters with
  **Edit Chapters** on the book's page; your file is not changed.

For the watch: open the book on the site, **... > Your Playlists**, type `Garmin`
and press **Create** (later, just pick it). Taking a book out of the playlist
removes it from the watch at the next sync.

## 3. Set up the watch

1. On the phone, open the `books.` site: **Settings > API Keys > Add API Key**.
   Name it `Garmin watch`, pick your own user, leave the expiry empty, press
   **Submit** and copy the key. It is shown once.
2. Install **Audiobooks Green** from the Connect IQ Store.
3. In the Connect IQ Store app on the phone, open the app's settings and fill in:

   | Setting | Value |
   | --- | --- |
   | server | `https://watch.<ip>.sslip.io` |
   | Your proxy (optional) | the same `watch.` address. Leave it empty and your key and position go through the developer's server |
   | API token | the key you copied |
   | login, password | leave empty: with those, syncing on pause stops after an hour |

4. On the watch, open it under the music providers. In its menu choose **Servers
   playlist > Garmin**.
5. **Settings > Sync progress when paused:** on.
6. **Full sync**, on the charger and near the Wi-Fi. If chapters are missing
   afterwards, sync again: only the missing ones are fetched.
7. Open the book under **Fully downloaded books** and start it. **Show files**
   lists the chapters.

Books download over Wi-Fi. Your position goes over Bluetooth when you pause, and
with every sync. Before listening on the watch after using the phone, choose
**Sync playback progress**. If both moved, the later one wins.

## 4. Listen on the phone

Open the `books.` address in the browser and sign in. An Audiobookshelf app from
the App Store should work too (untested): same address and login.

## If something is wrong on the watch

- **Playback, the time bar or resuming misbehaves:** some Garmin software has had
  trouble with one format or the other. Run setup again with `WATCH_AUDIO=mp3` (or
  `m4a`) after `sudo`, take the book out of the playlist, sync, put it back, sync.
  `auto` is the normal setting: original quality, converted only when needed.
- **Anything else:** `sudo docker logs --tail 80 audiobooks-watch` shows every
  request from the watch.

## Operations

| Task | Command (on the box) |
| --- | --- |
| Logs | `sudo docker logs --tail 80 audiobookshelf` (or `audiobooks-watch`) |
| Memory use | `sudo docker stats --no-stream` |
| Stop / start | `sudo docker stop audiobooks-watch audiobookshelf` / `sudo docker start audiobookshelf audiobooks-watch` |
| Remove | `sudo docker compose --project-directory /opt/audiobooks down`, delete the `books.` and `watch.` blocks from `/etc/caddy/Caddyfile`, `sudo systemctl restart caddy` |

Removing it leaves the books in `/srv/audiobooks` and your chapters and
positions in `/var/lib/audiobookshelf`. Neither is backed up off the box.

If the watch is lost, delete its key under **Settings > API Keys**. Changing your
password does not switch it off.

Audiobookshelf is pinned to 2.39.0: 3.x is a new major release, untested here.
