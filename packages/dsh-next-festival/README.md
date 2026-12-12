# dsh-next-festival

English | [中文](./README.zh.md)

The next festival or solar term across the regions you pick, with a countdown, at the top-left of the conversation. This plugin replaces `dsh-solar-term`: the 24 solar terms and their astronomy are now part of this bundle.

## What you get

```
┃ 大雪   12月7日
┃ 冬至 还有 10 天
```

- **Placement:** `conversation.header.leading`, the resident top-left seat of the main panel — the same place the old solar-term badge used. The badge sits in the header flow; it is no longer draggable.
- The first line is the **current solar term** and the date it began, the same two-line shape the old solar-term badge used. The bar on the left is coloured by the next date's kind: red for a public holiday, gold for a traditional one, green for an ethnic one, violet for a religious one, and the season's colour for a solar term (green / gold / ochre / blue-black for spring / summer / autumn / winter).
- The second line names the **next festival or solar term** followed by the countdown; on the day itself it reads "就是今天" / "today". Region names, the approximate flag and other detail live in the hover tip, not in the badge. With several regions selected, the badge still shows the single soonest candidate across all of them.
- Hovering, or focusing the badge with the keyboard, opens a tip immediately that shows the festival's region, every selected region, kind, local calendar day, time zone, and a note when a date is approximate. It also carries the solar-term window: **current solar term and next solar term with their exact transition moments to the minute**, plus the local UTC offset. **Dates shared by several selected regions are listed one per line** under "Also on this day", and the following dates get their own lines too. The same summary is in the badge's accessible label.
- It re-checks the clock every 30 seconds, refreshes when the window becomes visible again, and rolls over to the following date after the day ends.

## Regions

Mainland China (`cn`), Hong Kong (`hk`), Macau (`mo`), Taiwan (`tw`), United States (`us`), United Kingdom (`gb`, England and Wales), Singapore (`sg`), Malaysia (`my`). The Chinese regions include local traditional festivals and ethnic festivals; Hong Kong, Macau and Taiwan keep their local names (for example 佛誕, 天后誕, 雙十節). The 24 solar terms are astronomical and join the candidate list of **every** region.

## Where the setting lives

**Sidebar → Plugins → Installed → Next festival → Festival region.** This is the plugin's own page: the picker is registered into the `plugins.bundle.config` keyed slot, so it appears between the bundle description and its component rows, not in the general Settings page.

Tick any number of the eight regions, then press **Save**; at least one region must stay selected. All selected calendars plus the 24 solar terms are merged and the soonest date wins, so the badge still shows one entry — labelled with its region. An unsaved-change hint stays visible until you save, and the draft is dropped if you leave the page; a separate status line confirms a save and clears after a few seconds. A change made in another tab is reported instead of silently overwriting your draft. Preferences live in this browser's `localStorage` as `dsh-next-festival:regions` (JSON array); the legacy single-region key `dsh-next-festival:region` is read as the initial selection. They are deliberately not profile settings, so a different browser can pick its own. Badge and picker update immediately, and other tabs on the same origin follow along. Default: Mainland China.

## How the dates are computed

Everything runs locally in `lib/client.js`. There is no network call and no dependency.

| Rule | Examples | Method |
| --- | --- | --- |
| `fixed` | New Year, National Day, 7/1, 12/20, 10/10, 7/4, 11/5 | Calendar date |
| `lunar` | Chinese New Year, Lantern, Dragon Boat, Mid-Autumn, Buddha's Birthday, 三月三, 火把節 | `Intl` `chinese` calendar scanned backwards to a Gregorian date; leap months (`bis`) are skipped |
| `nth` | Thanksgiving, Mother's Day, US/UK bank holidays | Nth or last weekday of a month |
| `easter` | Good Friday, Easter Monday | Meeus/Jones/Butcher Gregorian Easter plus an offset |
| `islamic` | Hari Raya Puasa, Hari Raya Haji, 开斋节, 古尔邦节 | `Intl` `islamic-umalqura` calendar; marked approximate |
| `term` | the 24 solar terms, from 立春 to 大寒 | VSOP87D Earth longitude (Meeus Table 32.a) reduced to the sun's apparent longitude, solved by Newton iteration for each 15° multiple, minus ΔT |
| `table` | Losar, Shoton, Deepavali, Vesak, Thaipusam, Naadam, harvest festivals | Official 2026/2027 dates plus later calendar estimates, all approximate |

For each selected region, "today" is that region's local calendar day (its IANA time zone, via `Intl.DateTimeFormat`). This year's and next year's rules are expanded for every selected region, merged with the 24 solar terms, and sorted by days remaining: the soonest date wins, with ties broken by date and then kind (a festival beats a solar term on the same day). Each countdown is a pure day count against its own region's local day, so travelling or a different system time zone does not shift it by a day.

### Accuracy

- Lunar, weekday-rule, Easter and fixed dates are exact for the years `Intl` supports. The VSOP87D solar-term solver was checked against published 2026 almanac times: 清明 on 2026-04-05 and 冬至 on 2026-12-22 (04:50 UTC+8, i.e. 20:50 UTC on 12/21); the 2026 terms land in the same minute as the Purple Mountain Observatory values.
- Islamic dates follow the Umm al-Qura civil calendar; countries that observe the moon may differ by a day. Tibetan, Tamil and Buddhist-calendar festivals come from a year table: most 2026/2027 dates are official announcements (Xizang tourism bureau and Lhasa notices, China Tibet News, Malaysia JPA and the PM's Department, Singapore MOM, the Taiwan Gazette), while the remaining 2027–2030 entries are third-party calendar estimates. All of them carry an "约" / "approx." marker and a "check the official calendar" note.
- 泼水节 uses the customary 4/13 (the Dai New Year season runs 13–15 April); Naadam and the Indigenous harvest festival have no single national day, so a customary mid-year date is used. All three are approximate.
- Beyond the table, festivals with a fallback rule (Vesak, Naadam, harvest festivals) fall back to an estimated date; those without one are hidden rather than invented. The table needs updating every few years.
- Only the date itself is shown. Observed/substitute days, make-up holidays and the second day of a multi-day holiday (US federal observed dates, UK bank-holiday substitutes, Hong Kong/Macau/Taiwan 補假, Malaysia's second Hari Raya day) are not computed. Hong Kong's Boxing Day — "the first weekday after Christmas Day", not a fixed 12/26 — is the one exception handled through its published year table.
- 除夕 is computed as the day before Chinese New Year, not as 腊月三十: several consecutive years have no 30th day of the twelfth lunar month.
- A browser without the `chinese` or `islamic-umalqura` calendar skips those festivals and keeps the Gregorian ones; the solar terms are computed from `Math`/`Intl` only and remain available.
- If `localStorage` is unavailable, the choice lasts for the session and the picker says so.

## Install

```sh
dsh plugin add dsh-next-festival
```

Restart DSH once if the badge does not appear — Loader rows are read at start-up only. Uninstall `dsh-solar-term` if you still have it: both register into the same single header slot.

From a checkout of this repository:

```sh
node scripts/install.mjs --profile desktop --apply
```

## Tuning

| Want to change | Where |
| --- | --- |
| Festival list, names, rules | `FESTIVALS` in `lib/client.js` |
| Published dates for calendar-table festivals | the `years` maps in the same table |
| Region names and time zones | `REGIONS` |
| Solar-term names and season colours | `TERMS`, `SEASON_COLORS` |
| Astronomy series, ΔT, Newton solver | `VSOP_L`, `DELTA_T`, `sunLongitude`, `solveLongitude`, `termDay` |
| Badge size, colours, or kind colours | the `css` array and `KIND_COLORS` |
| Setting-page layout | `.dsh-nf-row` and friends in the `css` array |
| Refresh interval | `setInterval(tick, 30000)` in the badge component |

With a linked development install, editing `lib/client.js` is enough — client bundles are served from disk and picked up on the next page load.

## How it works

The host half, `lib/index.js`, is an empty `apply`. It exists so the package is a Loader row, which carries `dsh.client` into the browser boot graph. `lib/client.js` registers two slots: the badge into `conversation.header.leading`, and the region picker into `plugins.bundle.config` keyed by the package name. The second slot is declared by the Plugins page only while that page is open; `ctx.slots.inject` waits for it, so no restart is needed to make the picker appear. The solar-term astronomy (`VSOP_L`, `sunLongitude`, `solveLongitude`, `termWindow`) and the 24 `TERM_FESTIVALS` were merged from `dsh-solar-term` so that only one plugin owns the header seat.
