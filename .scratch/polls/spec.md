# Polls

**Status:** done

A Member asks the people of a Conversation to choose. One pull request, two tickets:

1. The server stores Polls and counts votes.
2. The dialog that makes one, and the Poll under its Message.

Not part of this: anonymous votes, an end time, Polls in Threads and by bots, adding choices later, and finding a Poll by its choices.

## Decisions

- A Poll belongs to a root Message, whose text is the question. So Mentions, alerts, unread counts, search, Pins, and Threads work as for any Message.
- 2 to 10 choices. Its author decides whether people can take one or several.
- Everyone in the Conversation sees who voted for what. The dialog says so.
- A vote can be changed or taken back until the author closes the Poll. Closing is final. An Admin can't close it, but can delete the Message in a public Channel.
- The question and the choices can't be edited, because votes would then mean something else.
- Voting is one request that says all of a Member's choices, so sending it twice changes nothing.

## Rules it touches

S1, S2, S4, S5, S9, and S10 in `docs/security-model.md`.
