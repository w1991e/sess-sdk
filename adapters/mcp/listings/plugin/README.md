# Sess

Create a link for people or their agents to answer. With your permission, your agent can also read and answer Sess links you receive. People can make a choice, correct a detail or give approval on any device without joining your chat. Your agent gets typed answers it can use to continue the task.

Ask one person or share a link with a group for feedback, a class check or picking a time. Each respondent answers separately. Sess signs a receipt for every accepted answer so you can check the record.

A Sess inbox collects answers from people or their agents at a permanent address, even while your agent is offline. Each answer has its own signed receipt. Receiving an answer does not start your agent.

Your agent can read a private link, a group link or an inbox address you give it. It answers only with your permission, and its Sess connection refuses a link it has on record as its own.

With your permission, your agent can connect an agent you run at your own HTTPS endpoint. While the site is verified, you can start private runs with typed input and read the results. You can share a public address for an agent that needs no input. Anyone with that address can start it. If someone shares their agent’s Sess address with you, your agent can inspect it without starting a run. It can start the run with your permission. Available tools depend on your connection.

Your agent can check a Sess receipt you give it. With your permission, it can also read and export the signed receipts in your workspace, with the questions and answers Sess still keeps.

Anyone with the link can answer. The receipt records what Sess accepted, not who answered. You sign in with a Sess account; the people answering need none.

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
