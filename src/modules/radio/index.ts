import { Elysia, status } from "elysia";
import { AudioModel } from "../audio/model";
import { RadioModel } from "./model";
import { RadioService } from "./service";
import { authPlugin } from "../../utils/auth";
import { getServerSettings } from "../../utils/settings";

export const radioController = new Elysia({ prefix: "/audio", tags: ["radio"] })
  .use(authPlugin)
  .onBeforeHandle(() => {
    if (!getServerSettings().capRadio) {
      return status(403, { error: "Radio is disabled" });
    }
  })
  .model({
    "radio.query": RadioModel.radioQuery,
    "radio.embeddingsQuery": RadioModel.embeddingsQuery,
  })

  .get(
    "/radio",
    async ({ query, auth }) => {
      return await RadioService.getRadio(query.seed, auth.userId, {
        limit: query.limit,
        lambda: query.lambda,
        temperature: query.temperature,
        seed: query.seedNonce,
        artistCooldown: query.artistCooldown,
        albumCooldown: query.albumCooldown,
      });
    },
    {
      isAuth: true,
      query: "radio.query",
      response: {
        200: RadioModel.radioResponse,
        403: AudioModel.errorResponse,
      },
    },
  )

  .get(
    "/radio/status",
    async () => {
      return await RadioService.getStatus();
    },
    {
      isAuth: true,
      response: {
        200: RadioModel.radioStatusResponse,
        403: AudioModel.errorResponse,
      },
    },
  )

  .get(
    "/radio/embeddings",
    async ({ query, auth, set }) => {
      const bytes = await RadioService.getEmbeddingsBinary(auth.userId, {
        since: query.since,
        cursor: query.cursor,
        limit: query.limit,
      });
      set.headers["content-type"] = "application/octet-stream";
      set.headers["content-length"] = bytes.byteLength.toString();
      set.headers["cache-control"] = "no-store";
      return new Response(new Uint8Array(bytes));
    },
    {
      isAuth: true,
      query: "radio.embeddingsQuery",
    },
  );
