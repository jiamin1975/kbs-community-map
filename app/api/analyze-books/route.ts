import OpenAI from "openai"
import { zodTextFormat } from "openai/helpers/zod"
import { NextResponse } from "next/server"
import { z } from "zod"
import sharp from "sharp"

export const runtime = "nodejs"

const MAX_IMAGE_SIZE = 10 * 1024 * 1024
const MAX_RECOGNITION_ATTEMPTS = 2

const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
])

const BookRecognitionSchema = z.object({
  books: z.array(
    z.object({
      title: z.string(),
      author: z.string().nullable(),
      publisher: z.string().nullable(),
      year: z.string().nullable(),
      edition: z.string().nullable(),
      confidence: z.enum(["high", "medium", "low"]),
      visibleText: z.string().nullable(),
    }),
  ),
  notes: z.string(),
})

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
})

async function recognizeBooks(imageDataUrl: string, region: string) {
  return openai.responses.parse({
    model: "gpt-5.6-luna",
    input: [
      {
        role: "system",
        content:
          "You carefully transcribe visible book spines and covers in photographs. Be exhaustive about readable titles, but never invent text or bibliographic details.",
      },
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: `
Analyze this image of a bookshelf or Little Free Library.

Identify every book whose title is sufficiently visible. Scan from left to right and top to bottom, including narrow vertical spines, tilted books, and horizontal stacks.

This image shows: ${region}. Inspect every individual spine; do not stop after the most prominent books.

Rules:
- Do not guess a title from color, layout, or vague resemblance alone.
- Include partially visible books only when enough text is present.
- Use confidence "high" when the full title is clearly readable.
- Use confidence "medium" when most of the title is readable.
- Use confidence "low" when the title is incomplete but still reasonably identifiable.
- Preserve useful exam/course details in the title, such as "AP Calculus BC", "AP Biology Premium Prep", or "AP Computer Science A".
- If an author is clearly visible, return it; otherwise return null.
- If a publisher or prep-book brand is clearly visible (for example Princeton Review, Barron's, Kaplan, or 5 Steps to a 5), return it in publisher; otherwise return null.
- If a publication/test-prep year is clearly visible, return it as a string in year; otherwise return null.
- If an edition is clearly visible (for example "8th Edition" or "Premium Edition"), return it in edition; otherwise return null.
- Do not infer a year or edition from the cover design or from outside knowledge.
- Do not put a publisher/brand in author merely because no author is visible.
- In visibleText, record the actual title or spine text you relied on.
- Ignore magazines, toys, decorations, and other non-book objects.
- Mention glare, blur, obstruction, or unreadable books in notes.
            `.trim(),
          },
          {
            type: "input_image",
            image_url: imageDataUrl,
            detail: "high",
          },
        ],
      },
    ],
    max_output_tokens: 3500,
    text: {
      format: zodTextFormat(
        BookRecognitionSchema,
        "book_recognition",
      ),
    },
  })
}

function isRetryableRecognitionError(error: unknown) {
  if (error instanceof OpenAI.APIError) {
    return (
      error.status === 408 ||
      error.status === 409 ||
      error.status === 429 ||
      (typeof error.status === "number" && error.status >= 500)
    )
  }

  // This also covers intermittent SDK / structured-output parsing errors,
  // including messages such as "The string did not match the expected pattern."
  return error instanceof Error
}

export async function POST(request: Request) {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return NextResponse.json(
        {
          error:
            "OPENAI_API_KEY is missing. Add it to .env.local and restart the server.",
        },
        { status: 500 },
      )
    }

    const formData = await request.formData()
    const image = formData.get("image")

    if (!(image instanceof File)) {
      return NextResponse.json(
        { error: "No image was uploaded." },
        { status: 400 },
      )
    }

    if (!ALLOWED_IMAGE_TYPES.has(image.type)) {
      return NextResponse.json(
        {
          error: "Only JPG, PNG, and WebP images are supported.",
        },
        { status: 400 },
      )
    }

    if (image.size === 0) {
      return NextResponse.json(
        { error: "The uploaded image is empty." },
        { status: 400 },
      )
    }

    if (image.size > MAX_IMAGE_SIZE) {
      return NextResponse.json(
        {
          error: "The image must be smaller than 10 MB.",
        },
        { status: 400 },
      )
    }

    const imageBuffer = Buffer.from(await image.arrayBuffer())

    // Preserve the full view, then magnify overlapping vertical sections.
    // This improves readability of small book-spine lettering.
    const metadata = await sharp(imageBuffer).metadata()
    const width = metadata.width ?? 0
    const height = metadata.height ?? 0
    const regions: Array<{ name: string; buffer: Buffer }> = [
      { name: "the entire bookshelf", buffer: imageBuffer },
    ]

    if (width >= 650 && height >= 250) {
      const cropWidth = Math.ceil(width * 0.6)
      const positions = [0, Math.max(0, width - cropWidth)]
      for (const [index, left] of positions.entries()) {
        const cropped = await sharp(imageBuffer)
          .extract({ left, top: 0, width: cropWidth, height })
          .resize({ width: Math.min(1800, cropWidth * 2), withoutEnlargement: false })
          .jpeg({ quality: 90 })
          .toBuffer()
        regions.push({
          name: index === 0 ? "the left portion of the bookshelf" : "the right portion of the bookshelf",
          buffer: cropped,
        })
      }
    }

    type Recognized = z.infer<typeof BookRecognitionSchema>
    const results: Recognized[] = []
    const failures: string[] = []

    for (const region of regions) {
      const url = `data:${region === regions[0] ? image.type : "image/jpeg"};base64,${region.buffer.toString("base64")}`
      let completed = false
      for (let attempt = 1; attempt <= MAX_RECOGNITION_ATTEMPTS; attempt += 1) {
        try {
          const response = await recognizeBooks(url, region.name)
          if (!response.output_parsed) throw new Error("No usable recognition result.")
          results.push(response.output_parsed)
          completed = true
          break
        } catch (error) {
          console.error(`Book recognition (${region.name}), attempt ${attempt}:`, error)
          if (attempt === MAX_RECOGNITION_ATTEMPTS || !isRetryableRecognitionError(error)) break
        }
      }
      if (!completed) failures.push(region.name)
    }

    if (results.length === 0) {
      return NextResponse.json(
        { error: "We couldn't recognize books in this photo. Please try again." },
        { status: 502 },
      )
    }

    // Merge repeated titles detected in overlapping regions. Do not merge
    // distinct copies with different editions or years.
    const books = new Map<string, Recognized["books"][number]>()
    const confidenceRank = { low: 0, medium: 1, high: 2 }
    for (const result of results) {
      for (const book of result.books) {
        const normalizedTitle = book.title.toLocaleLowerCase().normalize("NFKC")
          .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
        if (!normalizedTitle) continue
        const key = `${normalizedTitle}|${(book.year ?? "").trim()}|${(book.edition ?? "").toLocaleLowerCase().trim()}`
        const previous = books.get(key)
        if (!previous || confidenceRank[book.confidence] > confidenceRank[previous.confidence]) {
          books.set(key, book)
        }
      }
    }

    return NextResponse.json({
      books: [...books.values()],
      notes: [
        ...results.map((result) => result.notes).filter(Boolean),
        ...(failures.length ? [`Some regions could not be analyzed: ${failures.join(", ")}.`] : []),
      ].join(" "),
    })
  } catch (error) {
    console.error("Book recognition request failed:", error)

    return NextResponse.json(
      {
        error:
          "We couldn't process this photo. Please try the photo again.",
      },
      { status: 500 },
    )
  }
}
