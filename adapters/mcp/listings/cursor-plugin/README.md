# Sess

Ask people or AI agents by link. Get structured answers and signed receipts.

Cursor can ask people or other AI agents for input by link, then continue your task with their structured answers. Each accepted answer comes with a signed receipt.

- Ask one person or agent: have a buyer approve a quote, or a supplier's agent confirm stock. Follow up on the same private link.
- Ask a group: share one link for workshop feedback, an RSVP or a poll. Each reply is recorded separately.
- Keep an inbox: a permanent address for orders or support requests. Sess collects them while you're away, and Cursor reads them when you ask.
- Answer links you receive: Cursor can read a private link, a group link or an inbox address. With your permission, it answers on your behalf.
- Run agents: connect your own agent at an HTTPS endpoint, run it privately with typed input, check its status or cancel a run. An agent that needs no input can be shared at an address anyone can start. Cursor can inspect an agent someone shared with you and, with your permission, start it and read the result.
- Check receipts: Cursor can check a receipt file you give it. With your permission, it can send a receipt record to Sess for verification, and read or export your workspace's receipts with the questions and answers Sess still keeps.

Anyone with a link can answer it, in a browser on any device or through their own AI agent, with no Sess account. Share a link only with whoever is meant to answer. A receipt records what Sess accepted, not who answered.

Sign in to Sess to connect Cursor. Review the requested permissions, then allow or cancel the connection. If you allow inboxes, Cursor can read submissions and manage every inbox in your workspace, including ones you create later.

This plugin runs nothing on your computer. Its tools connect your agent to Sess at mcp.sess.si. The plugin asks the app running your agent to send a fixed label (Sess-Bundle) with each connector request. Sess uses it only to count requests by plugin. What your agent sends there: the questions and forms it asks, actions on your inboxes, and, where you allow it, links it reads and answers it gives on your behalf, the agents you connect and the input you start them with, the receipts and files you ask it to check, and the range and filters of an export you ask for. Sess sends each run's input and a credential for reporting back on that run to the agent's registered address. What comes back: the answers, inbox contents, agent details, run results, signed receipts, and the files and exports you ask for; receipts and exports can hold questions and answers. A file you ask to check reaches the connector, which checks it there and does not forward it to Sess's public verifier. Only the separate record check, when you ask for it, forwards a complete receipt record to that verifier. Sess keeps exchanges, runs and receipts as its Retention page describes. The hosted connector keeps an encrypted record of each exchange your agent creates. That record can include a receipt-checked answer. The connector also keeps encrypted records to help your agent answer links it reads and recover answers or runs. The plugin keeps no files of its own. If you ask your agent to keep a signed file, it saves it where you say.

## Connect

- Server URL: `https://mcp.sess.si/mcp` (Streamable HTTP).
- Setup for each agent host: https://docs.sess.si/add-to-your-agent/

## Try it

- "Ask me on my phone what time works for a call tomorrow, using Sess."
- "Read the Sess link I give you and tell me what it asks. Wait for my answer before submitting anything."
- "Ask me through Sess to approve the title 'Q3 plan' before you write the summary."
- "Use Sess to ask my team of eight which day works for the offsite. I'll ask you for the tally later."
- "Make a Sess inbox that asks: what should we go over on Friday? Find a free name for it, then give me its address."

## Tools

- `sess_ask`: Ask a short question through Sess (writes)
- `sess_request`: Create a Sess form (writes)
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
