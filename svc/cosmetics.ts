// Updates game cosmetic items in the database
import vdfparser from "vdf-parser";
import db, { upsert } from "./store/db.ts";
import { runInLoop } from "./store/queue.ts";

await runInLoop(
  async function cosmetics() {
    const itemsResp = await fetch(
      "https://raw.githubusercontent.com/dotabuff/d2vpkr/master/dota/scripts/items/items_game.txt",
    );
    if (!itemsResp.ok) {
      throw new Error(`Failed to fetch items_game.txt: ${itemsResp.status}`);
    }
    const itemsText = await itemsResp.text();
    const iconsResp = await fetch(
      "https://raw.githubusercontent.com/builder-247/node-dota2-cdn/main/build/icons.json",
    );
    if (!iconsResp.ok) {
      throw new Error(`Failed to fetch icons.json: ${iconsResp.status}`);
    }
    const icons = await iconsResp.json();
    const itemData = vdfparser.parse<any>(itemsText);

    const ids = Object.keys(itemData.items_game.items);
    console.log("%s cosmetics to process", ids.length);
    for (let itemId of ids) {
      const item = itemData.items_game.items[itemId];
      item.item_id = Number(itemId);
      const hero =
        item.used_by_heroes &&
        typeof item.used_by_heroes === "object" &&
        Object.keys(item.used_by_heroes)[0];
      if (hero) {
        item.used_by_heroes = hero;
      }
      if (!item.item_id) {
        return;
      }
      if (item.image_inventory) {
        const spl = item.image_inventory.split("/");
        const iconname = spl[spl.length - 1];
        if (icons[iconname]) {
          item.image_path = icons[iconname];
        }
      }
      await upsert(db, "cosmetics", item, {
        item_id: item.item_id,
      });
    }
  },
  1 * 60 * 60 * 1000,
);
