# Cadence

A local usage page for Hermes Desktop and Hermes Web. It shows a year heatmap, streaks, model mix, and where you used Hermes.

![Cadence in the new Hermes Desktop design: token totals, streaks, a year heatmap, models and where you used Hermes](assets/cadence-preview.png)

The picture uses sample numbers, not a real account.

## What it shows

- Current streak and longest streak, counted on days a chat was actually used
- A year heatmap with Monday, Wednesday, and Friday labels
- 30 day, 90 day, and all time ranges for tokens, peak day, models, and places
- This week against last week
- Busiest weekday and hour
- Chart, bars, or table for models and places
- Click a day to see the chats from that day

A continued chat counts on the day it continued. A model switch inside one chat is counted on each model. Cron and other automated sources do not keep a personal streak. Kanban and subagent sessions show in the heatmap and token totals, but a day with only those does not keep a streak either. Token totals are estimated across the days a chat was active. They are not a provider invoice.

## All profiles

By default Cadence reads the profile you are in. If you run several profiles, it can show them together instead:

```yaml
# config.yaml of the profile Desktop opens (usually default)
plugins:
  entries:
    cadence:
      settings:
        scope: all              # profile (default) or all
        exclude_profiles: []    # profiles to leave out of the all view
```

The page also has an All profiles and This profile switch. In the all view, each profile's `state.db` is opened read-only and copied into memory for that one report, and an Agents panel shows sessions and tokens by profile. The command takes `--scope all` or `--scope profile` too.

## Hermes Wrapped

Your year with Hermes Agent as a story you tap through, then share. Open it from the sidebar, the command palette (Open Hermes Wrapped), or the Hermes Wrapped button on the Cadence page.

![Hermes Wrapped slides in Dither and ASCII: the 2026 opening slide, your sigil, your messages and your archetype](assets/wrapped-slides.jpg)

- Messages, your busiest month and day, the hours you keep, streaks, models and tools
- GitHub pushes, commits and pull requests your agents shipped
- How often you thanked Hermes and how often you lost your cool, side by side, with the words you reached for most ("thank you", "what are you doing")
- Every agent profile counted together, with a pantheon of agents and their badges. Pick Agents beside the story to see one agent alone
- An archetype, your ascent from Mortal to Messenger of the Gods, and a sigil drawn from your own numbers
- Three styles: Dither, ASCII and Clean. Dither and ASCII fields follow your pointer like a lens, ripple where you tap, and dissolve between slides. The year, the big numbers and your sigil are drawn in text art. Pick a style beside the story
- Music while you tap through: two songs played on real recorded instruments (strings, piano, harp and drums, all public domain samples built into the plugin). Overdrive is upbeat with live drums and strings, and Nocturne is calm piano and harp. Every story starts with Overdrive as it opens. The sound button opens a panel to switch songs or mute, and Hermes remembers your choice
- Controls sit in a pixel-icon rail beside the story (agents, style, color, sound, play, share), so nothing covers the slides. On a phone they stay in the top bar
- A share studio with bento and poster cards for X, LinkedIn, square, Instagram post and Instagram story, in ten colors. Every card is signed CADENCE · WRAPPED 2026 along the bottom
- Choose Dither, ASCII or Clean beside Save image and Save video, and the cards and the video follow it
- Save video: the whole story as a video with transitions, scored with the song you picked, landing its big hit on your archetype reveal. In Dither or ASCII the texture moves through every scene

![Hermes Wrapped share cards: a dithered story poster, an ASCII X bento card and a dithered X poster, each signed CADENCE · WRAPPED 2026](assets/wrapped-cards.jpg)

Tap the right side of the story to go on and the left side to go back, or use the arrows beside it and your arrow keys. It fits Hermes Desktop in the classic and the new design, the web app, and phones.

A big year is read in steps with a progress bar. What has been read is saved as it goes, so a slow machine never starts over and the next open takes a moment.

Cards and videos are made on the device. Chat titles and project names never go on a card or in a video. Phrases are counted on the device too, and strong words are masked (f**k).

### Combine machines

Hermes on a laptop and a VPS? Count both in one Wrapped. Choose Combine machines in the agent menu: machines you have connected in Hermes can be added with one press. To add one by hand:

```sh
# on the other machine
hermes cadence wrapped --export --year 2026 > hermes-2026.json
# on this machine
hermes cadence wrapped --add hermes-2026.json
```

Only totals travel: counts by day, hour and month, models, tools and agent names. No chat text, titles or project names. Added machines live in `cadence/wrapped-machines` under your Hermes home, and `--remove NAME` stops counting one.

To open quickly, Wrapped keeps running counts in `cadence/wrapped-cache` under your Hermes home. The cache holds numbers only, never chat text, titles or project names, and is read again from scratch if the session store is replaced.

## Privacy

Cadence reads the selected profile's `state.db` in SQLite read-only mode, or every profile's when the scope is `all`. The desktop page asks Hermes to run `cadence summary` and `cadence wrapped` through the local `cli.exec` route. Combine machines asks Hermes to run `cadence wrapped --export` on a machine you have already connected, over that connection. Nothing is uploaded. There are no network calls, no secrets, and no telemetry.

## Install

After the catalog listing is merged:

```sh
hermes plugins install cadence
hermes plugins enable cadence
```

Then turn on the Cadence desktop page in Hermes Market, then Plugins (Capabilities, then Plugins, in the classic look and on Hermes 0.23.6 and earlier). It appears in the sidebar and in the command palette as Open Cadence.

## Commands

```sh
hermes cadence summary --json
hermes cadence summary --scope all --json
hermes cadence day 2026-01-15 --json
hermes cadence wrapped --year 2026 --json
hermes cadence wrapped --agent scout --json
hermes cadence wrapped --year 2026 --budget 45 --json
```

`--budget SECONDS` reads for at most that long. If the year is not finished, it prints `{"pending": true, "progress": 0.4}` and the next run picks up where it stopped.

`/cadence` in a Hermes session prints the current streak.

## Requirements

Hermes Agent `>=0.21.7`. Python comes with Hermes. No extra packages.

## License

MIT. See [LICENSE](LICENSE).
