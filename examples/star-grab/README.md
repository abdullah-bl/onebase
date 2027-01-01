# star-grab — a tiny game for testing real time

Every player is a dot. Move yours onto the star to score. The page shows how many updates arrive each second and how long a move takes to be answered.

## Run it

```bash
cd examples/star-grab
bun ../../src/cli.ts dev
```

Open the printed URL (http://localhost:8090) in two windows. **Add bot** puts more players on the board, each with its own connection.

## What it shows

- **One live query** — `world` returns the players and the star, and pushes to every window on each move.
- **Transactional mutations** — `move` checks the star and awards the point, so two players can't both take it.
- **A cron** — `prune` removes players who stopped sending.

It is for testing, not for a public server: a player is whoever holds its random key, and `move` accepts any position.

## Files

```
onebase/
  schema.ts   players, stars
  game.ts     world, move, prune
  crons.ts    runs prune every 5 seconds
public/index.html  the game, no build step
```
