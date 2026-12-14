# Talker landing policy

Only the dream forest chat redesign (item talker-dream-forest-chat-v1) is
authorized for automatic squash merge by pull request into szlaci3/talker main.
Ask for any other task, changes outside frontend presentation, tests, assets
and related documentation, or changes to hosting, dependencies or permissions.

Require completed factory review, resolved findings, task tests, and screenshot
comparison with both supplied references on desktop and mobile. Require successful
GitHub check "Talker verification" on the current proposal and all other checks
green. Wait for pending checks and return failures for repair. Never waive a check.

Run this on the combined tree before merge with the existing local dependencies:
`npm --prefix frontend test && npm --prefix frontend run test:functions && npm --prefix frontend run build`
Recheck after any head or base change. Require "Talker verification" on the
squash commit on main. Report deployment evidence separately.
