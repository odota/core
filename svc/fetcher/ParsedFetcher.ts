import { blobArchive } from "../store/archive.ts";
import db from "../store/db.ts";
import { insertMatch } from "../util/insert.ts";
import { MatchFetcherBase } from "./MatchFetcherBase.ts";
import config from "../../config.ts";
import { getRandomParserUrl } from "../util/registry.ts";
import { redisCountHash } from "../store/redis.ts";

export class ParsedFetcher extends MatchFetcherBase<ParsedData> {
  savedDataMetricName: MetricName = "reparse";
  useSavedData = Boolean(config.DISABLE_REPARSE);
  getData = async (matchId: number): Promise<ParsedData | null> => {
    const isAvailable = await this.checkAvailable(matchId);
    if (!isAvailable) {
      return null;
    }
    let data = null;
    const archive = await blobArchive.archiveGet(`${matchId}_parsed`);
    data = archive ? (JSON.parse(archive.toString()) as ParsedData) : null;
    return data;
  };
  fetchData = async (
    matchId: number,
    {
      leagueid,
      start_time,
      duration,
      pre_game_duration,
      origin,
      pgroup,
      url,
    }: ParseExtraData,
  ) => {
    try {
      // Make a HEAD request for the replay to see if it's available
      const headResp = await fetch(url, {
        method: "HEAD",
        signal: AbortSignal.timeout(10000),
      });
      if (!headResp.ok) {
        return { data: null, error: "Replay not found" };
      }
    } catch (e: any) {
      console.log(e.message);
      return { data: null, error: "Replay not found" };
    }

    // Pipelined for efficiency, but timings:
    // DL: 2967ms (curl http://replay152.valve.net/570/7503212404_1277518156.dem.bz2)
    // bunzip: 6716ms (bunzip2 7503212404_1277518156.dem.bz2)
    // parse: 9407ms (curl -X POST --data-binary "@7503212404_1277518156.dem" odota-parser:5600 > output.log)
    // process: 3278ms (node processors/createParsedDataBlob.mjs < output.log)
    // A 503 means the chosen parser had no free parse permit (it fails fast
    // instead of queueing), so retry the request on another random parser
    // before failing the job.
    const maxAttempts = 5;
    let resp: Response | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const parseUrl = await getRandomParserUrl(`/blob?replay_url=${url}`);
      console.log("[PARSER]", parseUrl);
      resp = await fetch(parseUrl, {
        signal: AbortSignal.timeout(180000),
      });
      if (resp.status !== 503) {
        break;
      }
      console.log("[PARSER] returned 503 (no parse permit available); retrying");
      await resp.text().catch(() => undefined);
    }
    // Throw if the http response is 4xx or 5xx (and not consume an attempt)
    if (!resp || !resp.ok) {
      throw new Error(`Parser response not ok: ${resp?.status}`);
    }
    const text = await resp.text();
    const parseData: ParsedData | null = text ? JSON.parse(text) : null;
    if (!parseData) {
      // Otherwise, it's an expected error so we should use an attempt
      console.log("[STATUS]", resp.status);
      return {
        data: null,
        error: `No parse data in ${resp.status} response (probably expected error)`,
      };
    }
    const instanceType = resp.headers.get("x-instance-type");
    if (instanceType) {
      redisCountHash("parser_instance_types", instanceType);
    }
    const result: ParsedData = {
      ...parseData,
      match_id: matchId,
      leagueid,
      // start_time and duration used for calculating dust adjustments and APM
      start_time,
      duration,
      pre_game_duration,
    };
    await insertMatch(result, {
      type: "parsed",
      origin,
      pgroup,
      endedAt: start_time + duration,
    });
    return { data: result, error: null };
  };
  checkAvailable = async (matchId: number) => {
    return Boolean(
      (
        await db.query(
          "select match_id from parsed_matches where match_id = $1",
          [matchId],
        )
      ).rows[0],
    );
  };
}
