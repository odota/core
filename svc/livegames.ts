// Updates the list of currently live games
import db from "./store/db.ts";
import redis from "./store/redis.ts";
import { runInLoop } from "./store/queue.ts";
import { getSteamAPIDataWithRetry, SteamAPIUrls } from "./util/http.ts";
import { parseJSONWithBigInts } from "./util/utility.ts";

await runInLoop(async function liveGames() {
  // Get the list of pro players
  const { rows: proPlayersList } = await db.query<ProPlayer>(
    "SELECT * FROM notable_players",
  );
  // Get the list of live games
  const url = SteamAPIUrls.api_top_live_game({
    partner: Math.random() < 0.5 ? 1 : 2,
  });
  const body = await getSteamAPIDataWithRetry<string>({ url, raw: true });
  const json: TopLiveGames = parseJSONWithBigInts(body);
  // If a match contains a pro player
  // add their name to the match object, save it to redis zset, keyed by server_steam_id
  for (let match of json.game_list) {
    if (match && match.players) {
      match.players.forEach((player, i) => {
        const proPlayer = proPlayersList.find(
          (proPlayer) =>
            proPlayer.account_id.toString() === player.account_id?.toString(),
        );
        if (proPlayer) {
          match.players[i] = { ...player, ...proPlayer };
        }
      });
      // convert the BigInt to a string
      match.lobby_id = match.lobby_id.toString();
      await redis.zadd("liveGames", match.lobby_id, match.lobby_id);
      await redis.setex(
        `liveGame:${match.lobby_id}`,
        28800,
        JSON.stringify(match),
      );
      // Keep only the 100 highest values
      await redis.zremrangebyrank("liveGames", "0", "-101");
    }
  }
}, 60 * 1000);
