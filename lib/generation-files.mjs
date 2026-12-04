// Which files Leonardo holds for a generation, shared by the download and delete scripts so
// that "everything is backed up" means exactly what the download script saves.

// Leonardo stores upscales as "variations" of an image, tagged with a transformType
// such as UPSCALE or UNIVERSAL_UPSCALER.
export const isUpscale = (v) => /UPSCALE/i.test(v.transformType ?? "") && v.url && v.status !== "FAILED";

// An image's video, if it has one.
export const videoUrlOf = (img) => img.motionMP4URL ?? (/\.mp4$/i.test(img.urls?.asset ?? "") ? img.urls.asset : null);

// The manifest keys of every file the download script saves for a generation when all
// kinds are downloaded: each original image (or its video, for video generations) and every upscale.
export function generationFileIds(gen) {
  const ids = [];
  for (const img of gen.generated_images ?? []) {
    if (!img.url) continue;
    const videoUrl = videoUrlOf(img);
    if (!videoUrl && gen.outputType !== "VIDEO") ids.push(img.id);
    if (videoUrl) ids.push(`video:${img.id}`);
    for (const v of img.generated_image_variation_generics ?? []) if (isUpscale(v)) ids.push(v.id);
  }
  return ids;
}
