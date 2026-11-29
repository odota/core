import { blobArchive } from "../store/archive.ts";
import { MatchFetcherBase } from "./MatchFetcherBase.ts";
import { insertMatch } from "../util/insert.ts";
import { config } from "../../config.ts";
import { redisCount } from "../store/redis.ts";

export class ApiFetcher extends MatchFetcherBase<ApiData> {
  useSavedData = Boolean(config.DISABLE_REAPI);
  getData = async (matchId: number): Promise<ApiData | null> => {
    let data = null;
    const archive = await blobArchive.archiveGet(`${matchId}_api`);
    data = archive ? (JSON.parse(archive.toString()) as ApiData) : null;
    return data;
  };
  fetchData = async (matchId: number) => {
    let match;
    try {
      // We currently can't fetch because the Steam GetMatchDetails API is broken
      // const url = SteamAPIUrls.api_details({
      //   match_id: matchId,
      // });
      // const body = await getSteamAPIData<MatchDetails>({
      //   url,
      // });
      // match = body.result;
    } catch (e: any) {
      if (e?.result?.error === "Match ID not found") {
        // Steam API reported this ID doesn't exist
        redisCount("steam_api_notfound");
      } else {
        console.log(e);
      }
    }
    if (match) {
      await insertMatch(match, {
        type: "api",
      });
      // insertMatch transforms the data before saving
      // So we need to read it back instead of returning match here
      const result = await this.getData(matchId);
      if (result) {
        return { data: result, error: null };
      }
    }
    return {
      data: null,
      error: "[APIDATA]: Could not get API data for match " + matchId,
    };

  };
  checkAvailable = () => {
    throw new Error("not implemented");
  };
}
