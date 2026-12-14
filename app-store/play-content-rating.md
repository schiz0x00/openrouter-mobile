# Google Play — Content rating + target audience answers

Status: ready to transcribe into Play Console → **App content → Target audience and content**.

---

## Source caveat — read this first

Play delegates the rating questionnaire to the **International Age Rating Coalition (IARC)**. I
could not reach IARC's site to quote the live question wording: `globalratings.com` is currently
returning **Cloudflare error 526 (Invalid SSL certificate)** from its own origin, so the failure is
on their side, not a client problem:

```
$ curl -sSL https://www.globalratings.com/ratings-v2/app-questionnaire/ -o -
error code: 526
```

What I *did* verify from Google directly: that the questionnaire is the IARC one, that unrated apps
may be removed, that misrepresentation of content can get an app rejected, and that target age
groups are `5 and under / 6-8 / 9-12 / 13-15 / 16-17 / 18 and over`.

So: the **answers** below are derived from a real audit of the app, not from guesswork, but the
**exact question wording** is not quoted verbatim. Before you submit, open the questionnaire from
Play Console and match each answer to the question actually on screen. The topic groupings below
match the IARC questionnaire's structure.

---

## 1. Why this app is rated the way it is

An audit of `src/` establishes:

- The app is an analytics and key-management client for an OpenRouter account: it reads
  balance, usage and activity, and with a Management key it also writes — creating, editing
  and deleting API keys, BYOK provider credentials and guardrails, and workspace spend caps.
- **No** violence, horror, blood, or combat of any kind. There is no art beyond abstract charts.
- **No** sexuality, nudity, or suggestive content.
- **No** user-generated content. The app renders data returned by OpenRouter's API; users cannot
  post, comment, upload, or publish anything.
- **No** chat, messaging, or user-to-user interaction of any kind.
- **No** ads, no ad SDK, no sponsored content, no ad tracking.
- **No** in-app purchases, no subscriptions, no Play Billing, no paid unlock.
- **No** gambling, real or simulated. (Note: the app *displays* spend and balance figures. Money is
  discussed; no wagering interface exists.)
- **No** drugs, alcohol, tobacco, or controlled substances.
- **No** profanity, crude humour, or user-visible free text other than what the user themselves
  types into their own key field.
- The single most adult-adjacent thing in the app is that it handles an **API credential** that
  can create, edit and delete keys on a real account. That is not a content-rating concern — it is a
  target-audience concern, handled in section 3.

Google's own warning applies: *"Misrepresentation of your app's content may result in its removal
or suspension."* Every answer below is the true answer, not the lowest-risk answer.

---

## 2. Content rating questionnaire — answers

### Category
| Question | Answer |
|---|---|
| Which category best describes your app? | **Business** (not a game) — see `play-store-listing.md` § "App category and type" (alternative: Productivity; Google offers no "Developer Tools" category, and "Tools" means device utilities) |

### Violence
| Does your app contain depictions of violence? | **No** |
| Does your app contain realistic violence, blood, or gore? | **No** |
| Does your app contain cartoon or fantasy violence? | **No** |
| Does your app contain weapons, or weapon use? | **No** |
| Does your app contain horror or "scary" content? | **No** |

### Sexuality
| Does your app contain sexual content or nudity? | **No** |
| Does your app contain suggestive content? | **No** |
| Does your app contain profanity or crude humour? | **No** |

### Language
| Does your app contain mild profanity? | **No** |
| Does your app contain strong or explicit language? | **No** |

### Controlled substances
| Does your app depict or reference alcohol, tobacco, or drugs? | **No** |
| Does your app encourage the use of any of these? | **No** |

### Gambling
| Does your app contain simulated gambling? | **No** |
| Does your app contain real-money gambling or wagering? | **No** |

### Miscellaneous
| Is your app a "kids' app", a "family app", or otherwise directed at children? | **No** |
| Does your app allow users to interact or exchange content with one another? | **No** |
| Does your app allow users to share their location with others? | **No** |
| Does your app share the user's current physical location with a third party? | **No** |
| Does your app contain user-generated content? | **No** |
| Does your app contain ads? | **No** |
| Does your app allow users to make in-app purchases? | **No** |
| Does your app let users earn a prize or reward? | **No** |
| Does your app contain or display user-contributed content? | **No** |

### Data questions IARC asks (these drive the icon alongside the age band)
| Question | Answer |
|---|---|
| Does your app **sell or share** user data with third parties? | **Yes** — see the reasoning note |
| Does your app **collect** user data? | **Yes** — the OpenRouter API key |
| Does your app allow users to create accounts? | **No** — accounts live on openrouter.ai, not with the developer |

#### Reasoning note on the two "Yes" data answers

Both are true and both are required by Play's User Data policy (*"Don't under-declare"*). The app
transmits the user's OpenRouter API key to `openrouter.ai`, which is a third party relative to the
Play developer. There is no account system, no analytics SDK, and no data leaving the device for
any other reason. If the questionnaire offers a finer-grained list, select only what applies — the
OpenRouter API key / account identifier.

If IARC ties the "shares data" answer to an ad/third-party-publisher concept specifically, and you
believe the OpenRouter transfer falls under the "user-initiated action" exemption, that is a
defensible reading — but answer honestly, and make sure `play-data-safety.md` and the privacy
policy tell the same story. **The three documents must not disagree.** A rating questionnaire that
says "no data sharing" next to a Data safety form that says "shared with OpenRouter" is a
contradiction a reviewer will find.

**Resolved 2026-09-28.** The three documents now agree: collected, shared with OpenRouter, for
app functionality, not tracking. The Apple App Privacy label, which had answered "No data
collected", was changed to match rather than the other way round. See
`privacy-nutrition-label.md` for the reasoning and for what to change together if the answer is
ever revisited.

### Expected result
| Authority | Expected rating |
|---|---|
| ESRB (US, Canada, Mexico) | **EVERYONE** — *"Content is generally suitable for all ages."* |
| PEGI (Europe, Middle East) | **PEGI 3** — *"suitable for all age groups."* |
| USK (Germany) | **USK: Altersfrei** (all ages) |
| ClassInd (Brazil), ACB (Australia), GRAC (Korea), etc. | All-ages equivalent |

If IARC calculates something above ALL-AGES, **do not fight it** — re-examine the answers. There is
nothing in this app that should score above the lowest band.

---

## 3. Target audience and content — the age groups

**Recommended: select `18 and over` only, and tick the Restrict Minor Access box.**

Rationale, and it is a real one rather than a hedge:

1. The app's core function is showing a user's OpenRouter **balance, spend, per-model analytics and
   API key inventory**. That is a personal financial and administrative view of a real account.
2. The app requires the user to supply a live bearer credential with account-admin potential — a
   Management key can create, edit and delete every key on the account. The app says so on the Connect
   screen before accepting one.
3. The audience is developers with a paid OpenRouter account, i.e. adults.
4. `18 and over` as the only group enables Play's **Restrict Minor Access** feature, which blocks
   users Google has identified as minors. That is a genuine fit, not a way to dodge scrutiny.

Play's own guidance on the 18+ band: *"To enable the Restrict Minor Access feature, select 18 and
over as your app's only target age group."*

### Families Policy is not in play
Play: *"Any apps that have at least one target audience age group that includes children must
comply with the Google Play Families Policy Requirements."* **Children** means the groups that
include under-13s: `5 and under`, `6-8`, `9-12`. Selecting `18 and over` alone means the Families
Policy, the Families Self-Certified Ads SDK requirement, and the approved-ads-SDK constraint do not
apply. Tick **"App is not designed for children"** in the neutral-age-screen declaration.

### If the publisher wants a broader audience
`13-15` and `16-17` can be added **without** triggering the Families Policy — the threshold is
under-13. But Play warns: *"You should only select age groups that include both adults and
children, if you truly have designed your app for all ages, not just because you want your app to be
available for all ages."* Adding 13-15/16-17 means genuinely having reviewed the app for those
users. A credential-holding spend dashboard has not been. Keep it at 18+.

---

## 4. Other App content declarations

| Declaration | Answer | Note |
|---|---|---|
| Privacy policy | **Required — supply an HTTPS URL** | Mandatory for *every* app, including ones that touch no personal data. See `play-data-safety.md` §3. |
| Ads | **No** | No ad SDK, no sponsored placements. The app contains no advertising of any kind. |
| App access (all functionality available without special access?) | **All functionality is available without special access** | There is no sign-in to the developer's service. The app reads a key the user pastes in themselves, so there is no account to hand the reviewer. If you select "restricted", Play will demand test credentials — and the only credentials that exist are real OpenRouter API keys, which you must not give to a third party. Select "no special access". |
| News app | **No** | |
| COVID-19 contact tracing / status | **No** | |
| Government apps | **No** | |
| Financial features | See the note below | |
| Health apps | **No** | |
| Permissions declaration form | **Should not be required** | It appears only for high-risk/sensitive permissions. The release merged manifest (re-verified 2026-12-13) declares only normal/install-time permissions — `INTERNET`, `VIBRATE`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `DETECT_SCREEN_CAPTURE` (minSdk 34), `USE_BIOMETRIC`, `USE_FINGERPRINT`, plus the app's own signature-level receiver permission — and `SYSTEM_ALERT_WINDOW`/`READ_EXTERNAL_STORAGE` are blocked in `app.json` and absent from it. Full list in `play-data-safety.md` §1. |
| Health and financial declarations | **No** | Read the next section. |

### The financial-features declaration — read this one

The app displays account balance, spend and per-model cost. It does not move money: there is no
payment, no transfer, no wallet, no banking, no investment. The figure shown is a read-only
reporting view of a balance the user already holds with OpenRouter, funded and spent entirely on
openrouter.ai.

Answer **No** to any declaration that asks whether the app provides financial features (banking,
payments, money transfer, trading, investing, or a financial account). The app is a *reporting UI
over* a balance, not a financial product. If a declaration is phrased as "does the app display
financial information about the user", answer Yes and point to the privacy policy.

---

## 5. Pre-submission checklist

- [ ] Every content question answered No except the two data questions, which are answered Yes.
- [ ] Target age: `18 and over` only, Restrict Minor Access ticked.
- [ ] "App is not designed for children" ticked → no Families Policy obligations.
- [ ] Ads: No.
- [ ] App access: "All functionality is available without special access".
- [ ] Expected outcome: ESRB EVERYONE / PEGI 3 / USK Altersfrei. Investigate anything higher.
- [ ] Release merged manifest re-checked against `play-data-safety.md` §1 before uploading
      (`blockedPermissions` applied; no sensitive/runtime permission has crept back in).
- [ ] Re-check on every release that adds a user-facing surface. A model-name renderer, a
      screenshot feature, or an in-app browser would change these answers.

---

## Sources

Retrieved 2026-09-28 by direct HTTP.

- Content rating requirements, IARC questionnaire flow, unrated-app removal risk, rating
  descriptions for ESRB / PEGI / USK —
  <https://support.google.com/googleplay/android-developer/answer/9859655>
- Target audience and content: the six age groups, Restrict Minor Access, Families Policy trigger —
  <https://support.google.com/googleplay/android-developer/answer/9285070>
- App content declarations, including access, ads, news, COVID, and the privacy policy rule —
  <https://support.google.com/googleplay/android-developer/answer/9859455>
- User Data policy (data-declaration consistency) —
  <https://support.google.com/googleplay/android-developer/answer/10144311>
- IARC questionnaire — **unreachable at time of writing** (Cloudflare 526, origin SSL invalid);
  https://www.globalratings.com/ratings-v2/app-questionnaire/
