# Sess

Sess turns your agent's questions into pages people can answer on any device. Use it for choices, corrections or approvals without bringing people into your chat. Your agent gets typed answers it can use to continue the task.

Ask one person, or share one link with a group for feedback, a class check or picking a time. Each person answers on their own page. Sess signs a receipt for every accepted answer, so people can keep the record and check it themselves.

Your agent can keep an inbox: a permanent Sess address that asks one question and keeps the answers for your agent, even while it is not running. Each answer is its own exchange, with its own signed receipt.

Your agent can also read and answer Sess links someone gives it: a link sent to you, a link shared with a group, or an inbox's address. It answers only when your instructions allow, and never a link it created.

Anyone with the link can answer, so share it only with the people you mean. The receipt records what Sess accepted, not who answered. You sign in with a Sess account; the people answering need none.

This plugin runs nothing on your computer. Its tools connect your agent to Sess at mcp.sess.si. What your agent sends there: the questions and forms it asks, actions on your inboxes, and, where you allow it, links it reads and answers it gives on your behalf. What comes back: the answers, inbox contents and signed receipts. Sess keeps exchanges and receipts as its Retention page describes; when your agent answers a link, the connector also keeps an encrypted record so the answer can be recovered. The plugin keeps no files of its own. If you ask your agent to keep a signed file, it saves it where you say.

## Connect

- Server URL: `https://mcp.sess.si/mcp` (Streamable HTTP).
- Setup for each agent host: https://docs.sess.si/add-to-your-agent/

## Try it

- "Ask me on my phone what time works for a call tomorrow, using Sess."
- "Ask me through Sess to approve the title 'Q3 plan' before you write the summary."
- "Use Sess to ask my team of eight which day works for the offsite. I'll ask you for the tally later."
- "Make a Sess inbox that asks: what should we go over on Friday? Find a free name for it, then give me its address."

## Tools

- `sess_ask`: Ask a short question through Sess (writes)
- `sess_request`: Ask a person through Sess (writes)
- `sess_response`: Read Sess answers and inboxes (read-only, safe to repeat)
- `sess_publish`: Show the next Sess step (writes, cannot be undone, safe to repeat)
- `sess_complete`: Finish an exchange or close a group (writes, cannot be undone, safe to repeat)
- `sess_inbox`: Manage your Sess inboxes (writes, cannot be undone; listed only where the connection allows `sess:inboxes`)
- `sess_read_link`: Read a Sess link you were given (read-only, safe to repeat; listed only where the connection allows `sess:answer`)
- `sess_answer`: Answer a Sess link you were given (writes, cannot be undone, safe to repeat; listed only where the connection allows `sess:answer`)
- `sess_read_agent`: Read your connected agents (read-only, safe to repeat; listed only where the connection allows `sess:agents`)
- `sess_agent`: Manage your connected agents (writes, cannot be undone; listed only where the connection allows `sess:agents`)
- `sess_read_run`: See runnable agents and read your runs (read-only, safe to repeat; listed only where the connection allows `sess:invoke`)
- `sess_invoke`: Run agents in your workspace (writes, cannot be undone; listed only where the connection allows `sess:invoke`)
- `sess_verify`: Check a Sess receipt (read-only, safe to repeat; listed only where your Sess connection offers it)
- `sess_verify_record`: Check a Sess receipt record (read-only, safe to repeat; listed only where your Sess connection offers it)
- `sess_receipts`: Read your receipts (read-only, safe to repeat; listed only where the connection allows `sess:receipts`)
- `sess_export_receipts`: Export your receipts (read-only, safe to repeat; listed only where the connection allows `sess:receipts`)

## Help

- Support: https://docs.sess.si/support/
- License: Apache-2.0
