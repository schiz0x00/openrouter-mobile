# Terms of Service — OpenRouter Mobile

**Last updated:** 15 December 2026
**Applies to:** OpenRouter Mobile for iOS and Android (bundle id / package `github.schiz0x00.openrouter`)
**Contact:** makan.midyaty@gmail.com

These Terms ("Terms") are a legal agreement between you and the individual developer of
OpenRouter Mobile ("the Developer") regarding your use of the OpenRouter Mobile
application (the "App"). By installing or using the App, you agree to these Terms.

---

## 1. The App is an unofficial, independent client

1.1 The App is **not affiliated with, endorsed by, sponsored by, or operated by
OpenRouter**. "OpenRouter" is a trademark of its respective owner. The Developer does not
claim any ownership of OpenRouter, its API, or its brand, and is not authorised to speak
for it.

1.2 The App is a third-party tool that reads and displays information from OpenRouter's
public API. It adds no service of its own. If it stops working because OpenRouter changed
its API, removed an endpoint, or changed its access rules, that is a compatibility break,
not a defect the Developer is obliged to fix on any particular schedule.

1.3 "OpenRouter Mobile", the App's name, and the App's iconography identify the tool, not
the service. They are not an assertion of connection to or endorsement by OpenRouter.

## 2. You supply your own credential; the Developer has no account on your behalf

2.1 The App has **no sign-up, no account, and no backend**. Its account features require
you to paste in an OpenRouter API key that **you** create and own on your own OpenRouter
account; browsing the public model catalog (the Models list, model detail, and
provider/lab logos) works with no key at all, and connecting a key is optional. The
Developer has no account, no key, and no access to your OpenRouter account.

2.2 You are solely responsible for the security of your API key. Treat a Management
key as you would a password for your entire OpenRouter account, and treat a
regular inference key as a password for its own spend and usage.

2.3 **Understand the difference between OpenRouter key types.** OpenRouter issues at least
two classes of credential, and they are not a subset relationship:

- a **regular inference key** can run completions and read its own usage and limits, but
  cannot read your account balance, your activity rollup, your analytics, or your list of
  keys;
- a **Management key** can read your balance, activity and analytics and can create, edit
  and delete **every** API key on the account — but OpenRouter rejects it for running
  completions.

A Management key is, in effect, administrative access to your whole account. Only connect
one on a device you control, and give it a spend limit and an expiry. The App surfaces
this distinction in its UI; it does not remove it.

2.4 On iOS and Android, the App stores your key in your device's secure store (iOS
Keychain / Android Keystore) and never writes it to app storage, a log, or a URL. That
raises the bar against casual extraction. It does not create a security boundary against
an attacker who already has your unlocked device, malware, or a jailbreak. You accept
that residual risk. The web build is different: there is no system secure store, so the
App refuses to persist your key at all and holds it in memory for that browsing session
only. It does not fall back to browser storage, because any script on the page could
read it there.

2.5 The App does not use Face ID, Touch ID, or any other biometric prompt, and requests no
protected-resource permission. On iOS and Android, the key is protected by the platform
keychain and the device lock, and nothing more. On the web build neither protects it:
the key is held in memory for the browsing session only (see 2.4).

2.6 On iOS the Keychain entry can survive deleting and reinstalling the App under the same
bundle identifier. "Delete the App" is not necessarily a revoke. Use **Settings → Privacy
→ Delete all local data**, and/or revoke the key at
<https://openrouter.ai/settings/keys>, if you need it to be certainly gone.

## 3. OpenRouter's own terms govern all actual API use

3.1 Every **account request** the App makes is a request **you** make, authenticated
with **your** credential, against **OpenRouter's** servers. Two kinds of request
carry no key: logo requests, and the public catalog reads (models, model
endpoints, providers), which are made unauthenticated. All of these requests are
subject to [OpenRouter's Terms of Service](https://openrouter.ai/terms) and
[Privacy Policy](https://openrouter.ai/privacy), which the Developer does not control and
is not a party to.

3.2 Your use of OpenRouter, including any inference you run, any account you hold, and any
charges incurred, is a matter between you and OpenRouter alone. The Developer's
relationship with OpenRouter, if any, is not a condition of your use of the App and does
not alter OpenRouter's obligations to you.

3.3 You are responsible for complying with the laws and regulations that apply to your use
of the App and of OpenRouter in your jurisdiction.

## 4. Spend, and the limits of the Developer's responsibility

4.1 **The Developer is not liable for API spend, charges, or any loss of funds on your
OpenRouter account.** This is the most important limitation in these Terms.

4.2 OpenRouter API keys are, by default, unlimited in spend and do not expire on their own.
What the App can do about that depends on the kind of key you connected. With a regular
inference key, limits and expiry are set only at OpenRouter
(<https://openrouter.ai/settings/keys>); the App cannot set, enforce, or raise a limit on
your behalf, and links you there instead. With a Management key, the App can set a spend
cap (including its reset interval) when you create or edit a key, and an expiry only when
you create a key — expiry cannot be changed once the key is created, so to change it,
create a replacement key. The choices in those screens, including any prefilled default
cap, are yours to review and change before you save.

4.3 You are solely responsible for setting spend limits and expiry on any key you connect
to the App — at openrouter.ai for a regular key, or in the App's screens for a Management
key (spend cap and reset interval on create or edit; expiry only when creating) — and
for monitoring the usage of that key. If a key is compromised and is used to incur
charges, those charges are yours.

4.4 If you submit a support request about spend, the Developer will make a reasonable
effort to help you locate the relevant OpenRouter control, but the Developer has no
visibility into OpenRouter's billing and cannot issue, reverse, or dispute a charge.

## 5. No warranty

5.1 **THE APP IS PROVIDED "AS IS" AND "AS AVAILABLE", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED**, including but not limited to the warranties of merchantability, fitness for
a particular purpose, title, and non-infringement.

5.2 The Developer makes no warranty that the App will be uninterrupted, error-free,
secure, or available at any particular time, or that any figure it displays will be
accurate, complete, or current. Usage figures shown in the App are snapshots of what
OpenRouter returned at the moment of the request, and OpenRouter's figures are the
authoritative ones.

5.3 The Developer makes no warranty that any feature will remain available. OpenRouter
may change, deprecate, price, or withdraw any endpoint, key type, or capability. Screens
gated on a Management key may stop working if OpenRouter changes what a Management key can
do.

5.4 Nothing in these Terms excludes or limits liability that cannot lawfully be excluded
or limited, including liability for death or personal injury caused by negligence, for
fraud, or for any other liability that applicable law does not permit to be waived. To the
maximum extent permitted by law, the Developer's aggregate liability arising out of or
related to the App is limited to **USD 100** (or the equivalent in your local currency),
and the Developer is not liable for indirect, incidental, special, consequential, or
punitive damages, or for loss of profits, revenue, data, goodwill, or business
interruption, however caused and regardless of the legal theory, even if advised of the
possibility of such damages.

## 6. Your responsibilities

6.1 You agree not to use the App to violate any law, to violate OpenRouter's terms, to
attack or overload OpenRouter's API, or to attempt to extract or reverse-engineer the key
out of the device.

6.2 You are responsible for the accuracy and legality of the API keys you use, and for
complying with export, sanctions, and end-use restrictions that apply to the models you
access through OpenRouter.

6.3 You must not redistribute, repackage, or publish this App, or submit it to another app
store under your own account, without the Developer's written permission.

## 7. Your data

The Developer collects no personal data: the App has no backend, no analytics, and no
crash reporting. On iOS and Android, the App stores your key in your device's secure
store and a redacted key label, key type and OpenRouter account id in on-device app
storage; on the web build it holds the key (and, likewise, that profile) in memory for
the browsing session only, with no secure store (see 2.4). It holds account figures in
memory only. See the [Privacy Policy](privacy-policy.md). Your OpenRouter account data
itself is held by OpenRouter, under their privacy policy.

**Settings → Privacy → Delete all local data** removes the stored key, the stored key
profile, every cached account figure, copies of the key on the clipboard that this app
registered — including, where it captured one, a copy of the connected key — your
marketplace-visibility preference, the cached public catalog and cached logos, and
your theme preference (which resets to System), and reports exactly what it could and
could not remove. A copy still on your clipboard from elsewhere, which this app cannot
identify, may remain — clear it from your clipboard app. Use it before deleting the
App, particularly on iOS.
**Settings → Disconnect** does the same for the key and the cached data — clearing
copies of the key on the clipboard that this app registered, including, where it
captured one, a copy of the connected key (a copy from elsewhere may remain — clear it
from your clipboard app) — and resets your marketplace-visibility preference to off,
leaving your theme preference and the credential-free public catalog/logo caches; use
the full wipe to remove those too.

## 8. Third-party services and links

The App links to OpenRouter's website and, if the Developer publishes one, an issue
tracker. Those are third-party services with their own terms and privacy policies. The
Developer is not responsible for third-party content, availability, or conduct.

## 9. Termination

9.1 You may stop using the App at any time. On iOS, run **Settings → Privacy → Delete all
local data** in the App before uninstalling it, or revoke the key at OpenRouter, if you
want the credential to be certainly gone. Uninstalling alone may leave the Keychain
entry behind (see 2.6).

9.2 These Terms terminate automatically if you materially breach them. On termination you
must stop using the App and disconnect any connected key.

## 10. Changes

The Developer may update these Terms. The "Last updated" date at the top changes with
them, and the current version is always published at the URL in the app's App Store
listing. Continuing to use the App after a change means you accept the updated Terms.

## 11. General

11.1 **These Terms are a contract between you and the Developer only.** They do not create
any relationship with, obligation of, or benefit for OpenRouter or any other third party.

11.2 If any provision is found unenforceable, the rest remain in force. A waiver on one
occasion is not a waiver on another.

11.3 These Terms are governed by the laws applicable where the Developer resides, without
regard to conflict-of-law rules, and excluding the UN Convention on Contracts for the
International Sale of Goods. Courts there have exclusive jurisdiction, without prejudice
to any mandatory consumer protections available to you where you live.

11.4 **If you are a consumer in the European Union or the United Kingdom**, the mandatory
consumer protections of your country of residence apply to you in addition to these Terms
and are not excluded by clause 11.3. Nothing here limits a statutory right you have under
the Consumer Rights Act 2015 (UK) or the Consumer Rights Directive (EU).

## 12. Contact

Questions about these Terms: **makan.midyaty@gmail.com**
