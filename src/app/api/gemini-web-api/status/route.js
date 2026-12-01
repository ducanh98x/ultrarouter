import { NextResponse } from "next/server";
import { apiError } from "@/lib/geminiWebApi/api";
import { getDocker, listInstances, readConfig } from "@/lib/geminiWebApi/instances";

export const dynamic = "force-dynamic";

// GET /api/gemini-web-api/status
export async function GET() {
  try {
    const config = await readConfig();
    const docker = getDocker();
    const listed = await listInstances();
    const status = listed.docker;
    const image = { ref: config.image, present: false, digest: "" };

    if (status.cli && status.daemon) {
      image.present = await docker.imagePresent(config.image);
      if (image.present) image.digest = await docker.imageDigest(config.image);
    }

    const counts = { running: 0, stopped: 0, error: 0 };
    for (const instance of listed.instances) {
      const state = instance.container?.state;
      if (state === "running") counts.running += 1;
      else if (state === "exited" || state === "created") counts.stopped += 1;
      else counts.error += 1;
    }

    return NextResponse.json({
      docker: status,
      image,
      config,
      instances: counts,
      orphans: listed.orphans,
    });
  } catch (error) {
    return apiError(error);
  }
}
