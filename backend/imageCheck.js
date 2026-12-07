import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { pipeline, RawImage, env } from '@huggingface/transformers';

// Ensure an invalid/expired HF_TOKEN in .env doesn't cause 401 Unauthorized on public models.
delete process.env.HF_TOKEN;
delete process.env.HUGGING_FACE_HUB_TOKEN;
env.allowRemoteModels = true;
env.cacheDir = process.env.HF_CACHE_DIR || path.join(os.tmpdir(), 'hf-cache');

const MODEL_ID = process.env.ANIMAL_MODEL_ID || 'Xenova/resnet-50';

// ImageNet classes 0 to 397 are animals. Classes 398 and up are objects.
const ANIMAL_MAX_INDEX = 397;

const BLUR_THRESHOLD = Number(process.env.BLUR_THRESHOLD || 60);
const MIN_ANIMAL_CONFIDENCE = Number(process.env.MIN_ANIMAL_CONFIDENCE || 0.15);
const APPROVE_CONFIDENCE = Number(process.env.APPROVE_CONFIDENCE || 0.7);

let classifierPromise = null;
let animalLabels = new Set();

function getClassifier() {
  if (!classifierPromise) {
    classifierPromise = pipeline('image-classification', MODEL_ID, { dtype: 'q8' })
      .then((classifier) => {
        const id2label = classifier.model.config.id2label;
        animalLabels = new Set(
          Object.entries(id2label)
            .filter(([index]) => Number(index) <= ANIMAL_MAX_INDEX)
            .map(([, label]) => label)
        );
        return classifier;
      })
      .catch((err) => {
        classifierPromise = null;
        throw err;
      });
  }
  return classifierPromise;
}

async function blurScore(imageBuffer) {
  const { channels } = await sharp(imageBuffer)
    .grayscale()
    .convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0] })
    .stats();
  return channels[0].stdev ** 2;
}

export async function checkAnimalImage(filePath) {
  const jpeg = await sharp(filePath)
    .rotate()
    .resize({ width: 1024, withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toBuffer();

  const fileHash = crypto
    .createHash('sha256')
    .update(await fs.promises.readFile(filePath))
    .digest('hex');

  // 1. Blur check
  const blur = await blurScore(jpeg);
  if (blur < BLUR_THRESHOLD) {
    return {
      status: 'rejected',
      reason: 'The photo is too blurry. Please upload a clearer picture.',
      fileHash,
    };
  }

  // 2. Animal check
  let results;
  try {
    const classifier = await getClassifier();
    const image = await RawImage.fromBlob(new Blob([jpeg], { type: 'image/jpeg' }));
    results = await classifier(image, { top_k: 5 });
  } catch (error) {
    console.error('AI animal check failed:', error);
    return {
      status: 'pending_review',
      reason: 'Photo queued for manual review.',
      fileHash,
    };
  }

  const topAnimal = results.find((result) => animalLabels.has(result.label));

  if (!topAnimal || topAnimal.score < MIN_ANIMAL_CONFIDENCE) {
    return {
      status: 'rejected',
      reason: 'No animal was detected in this photo. Please upload a photo of the animal.',
      fileHash,
    };
  }

  // 3. Decide based on confidence
  const confident = topAnimal.score >= APPROVE_CONFIDENCE;

  return {
    status: confident ? 'approved' : 'pending_review',
    reason: confident ? 'Animal detected.' : 'Needs a quick review by our team.',
    suggestedSpecies: topAnimal.label,
    confidence: Number(topAnimal.score.toFixed(2)),
    fileHash,
  };
}

export function warmupClassifier() {
  getClassifier().catch((err) =>
    console.error('Background AI model warmup failed:', err)
  );
}