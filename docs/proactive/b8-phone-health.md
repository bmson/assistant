# B8 phone health summaries

In **Settings → Services → Health summaries**, Sleep & wake, Steps, and Workouts each start off. Confirming a category asks Apple Health for read access to that type only. The app shows the available summaries when the screen opens, returns to the foreground, or is refreshed. Turn a category off to stop its reads and clear its result. The app preference controls the feature on this phone. Apple Health permissions can be managed in Health.

After turning on Sleep & wake, the owner can choose **Turn on automatic refresh** and confirm the separate sleep disclosure. **Cancel** leaves automatic refresh off. **Turn off automatic refresh** stops automatic reads without removing manual sleep access. It starts off, including for people who already enabled a category. When Assistant becomes active, this option checks only sleep analysis on the phone, even outside Settings. It also refreshes when the active app learns a different owner time zone. It never asks for new access, runs a background job, or shares the result. Opening the Health screen still checks all selected categories.

Turning off automatic refresh leaves manual Sleep & wake checks available. Leaving the active scene or turning off automatic refresh discards an unfinished automatic read. Turning off Sleep & wake also clears the automatic choice. Turning the category back on requires a separate decision about automatic refresh.

The phone keeps samples in memory only while calculating a summary. The app persists only the category choices. B8's local screen has no health upload, server consent, or restore dependency. Missing data stays unavailable, including when HealthKit withholds samples. A zero step total requires a returned measurement.

The configured owner time zone is used when available, with the phone's time zone as the offline fallback. Steps use a daily HealthKit aggregate. Workouts show the count and total duration of workouts started and completed that day. Sleep uses the overnight search window from the prior evening at 18:00 through noon. The window shown comes from the longest observed episode by asleep duration. An estimated wake requires an explicit awake interval from the same source beginning at the last asleep boundary and lasting at least ten minutes. The end of a sleep window alone leaves wake unavailable.

For an estimated wake, the screen shows when this iPhone first had that estimate during the current session. Both times include the local UTC offset so repeated clock times are distinguishable. “Known by 07:00” includes exactly 07:00 in the displayed time zone. A later first reading shows “Known after 07:00”. When no wake estimate is available, neither label appears.

Refreshing the same estimate on the same owner-local day and in the same time zone preserves its first availability. “Updated” shows the latest successful read. A changed or unavailable estimate, a different day or zone, withdrawal, or relaunch discards the earlier evidence. Superseded reads cannot restore it.

## Acceptance

Synthetic inputs cover a 06:42 estimated wake available at 06:55, at the inclusive 07:00 cutoff, and after the cutoff at 07:01. The latter can display a wake time when it arrives but misses the deadline. A sleep-window end of 07:00 without wake evidence stays unknown. The tests also cover both daylight-saving transitions and category withdrawal during a read. The separate G2 debug preview uses this same calculation with fictional sleep and awake intervals. [Synthetic morning briefing](g2-derived-health.md#synthetic-morning-briefing)

Tests with a synthetic reader cover upgrading with category access alone, opting in separately, timing a delayed response at completion, repeated activation, leaving the app, a time zone change and both withdrawal paths. The signed-in Settings fixture checks cancellation, confirmation and removal of the option without transport.

The foreground phone slice leaves the B8 board item open. Native permission behavior and background delivery require device evidence. The owner criterion of wake time known by 07:00 on 90% of opted-in days requires a separately authorized pilot, including agreed eligibility and time-zone rules. Synthetic results do not measure that rate. Server delivery remains dependent on G2.
