# Supported use

This page describes the configuration this project supports and the responsibilities that the providers' own terms place on whoever runs it. **It is guidance, not a licence condition.** The code is under the MIT licence in [LICENSE](LICENSE), unchanged and with no added restrictions; nothing here limits what that licence allows.

This project is a complementary connector: it lets an assistant you already use call the Capy API on your behalf, through your own deployment. It does not replace either product and is not a hosted service.

The supported way to use it:

- Run it yourself, on your own Cloudflare account, for your own Capy account or one whose owner has authorised you.
- Use only API keys issued to you or authorised by their owner. One deployment serves one owner; do not share a deployment or a key between people.
- Respect the providers' limits. The scheduled scan backs off when Capy answers 429 with `Retry-After` and when a key is refused, and a refused tool call is returned to the client as refused. Do not remove or work around that, do not retry in a loop, and do not raise the scan rate.
- Follow each provider's current terms, acceptable-use rules, approvals and plan entitlements. Their terms apply to you as the operator; this project gives you no rights under them.

Not supported by this release:

- Automating either product's user interface, or extracting or reusing browser or consumer sessions.
- Proxying, reselling or pooling subscriptions or accounts, or giving several people access through one account.
- Evading usage, billing, rate or approval limits.
- Forcing or simulating wake-ups of ordinary chats. Notifications go only to a host that subscribed through the documented mechanism, and are off by default.
- Health information, payment card data or other regulated data, and credentials or data you have no right to share.
- A public or shared hosted service, or an app-directory listing. This release is for self-hosting only.

The defaults follow from this: a private D1 database, secrets only in Cloudflare secret bindings, the approval page behind Cloudflare Access, no public debug or log endpoint, no schedule, no callback host, and delegation, ownership and continuity features off.

This is guidance for operators, not legal advice and not a compliance certification.
