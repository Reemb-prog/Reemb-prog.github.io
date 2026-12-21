---
title: "What CLIP Similarity Actually Tells You About an Image"
description: "CLIP score is standard for evaluating text-to-image models, but it hides severe blind spots. Here is what it measures, where it fails, and how to verify it."
date: 2026-12-21
category: research
tags: Machine Learning, Diffusion Models, Evaluation, Computer Vision
slug: what-clip-similarity-actually-tells-you-about-an-image
generated: gemini-3.8-flash
---

When you generate hundreds of images across an experiment, you cannot inspect every output by hand. Most research setups default to CLIP score to check whether generated images match their text prompts. It is fast and standard, but treating it as a ground-truth measurement of alignment will quickly lead you to the wrong conclusions.

## How the score is actually calculated

CLIP (Contrastive Language-Image Pre-training) relies on two separate neural networks: a text encoder and an image encoder. During pre-training, both encoders learn to project images and matching text captions into a shared embedding space of fixed dimension, typically 512 or 768 numbers.

The CLIP score between an image and a text prompt is the cosine similarity between their normalized embeddings:

$$\text{similarity} = \frac{\mathbf{u} \cdot \mathbf{v}}{\|\mathbf{u}\|_2 \|\mathbf{v}\|_2}$$

When both vectors are normalized to unit length, this formula reduces to their dot product. The result is a scalar that mathematically falls between -1.0 and 1.0. In practice, when using standard pre-trained CLIP weights on generated images, raw cosine similarity values usually fall between 0.15 and 0.35.

Some evaluation libraries scale this value by 100 or apply a ReLU to make the numbers look friendlier. Beneath that cosmetic adjustment, the score is simply measuring how close two vectors point on a high-dimensional unit sphere. If the visual features CLIP learned to associate with the tokens in your prompt are present in the image, the vectors point in similar directions, and the score increases.

## What the score reliably captures

CLIP score became standard because it genuinely solves the coarse alignment problem. It tells you whether an image is in the right ballpark without requiring human intervention.

When I ran experiments on Stable Diffusion 1.5—such as testing parameter sweeps for conditioning weights and classifier-free guidance—CLIP score proved useful for identifying obvious failure boundaries:

- Complete generation collapses: pure noise, grey washouts, or severe structural corruption produce very low CLIP scores.
- Missing primary subjects: if the prompt asks for "a red bicycle parked next to a stone fountain" and the diffusion model produces only a stone wall, the score drops noticeably.
- High-level style and medium: CLIP readily distinguishes between a digital illustration, an oil painting, a pencil sketch, and a photograph.

If you need a rough filter to discard the bottom twenty percent of generations before you look at the rest, CLIP score handles that task well. It is cheap to run in batches on a single GPU, and it does not require hosting a large vision-language model just to perform a basic sanity check.

## The structural blind spots

The trouble begins when you use CLIP score to measure subtle quality differences, or when you assume that a higher score means the model understood the prompt. Because CLIP was trained to maximize similarity on massive datasets of web-scraped image-text pairs, it relies heavily on keyword co-occurrence rather than structural syntax.

### Attribute binding

CLIP struggles with binding specific colors, materials, or sizes to specific objects. If your prompt is "a red cube and a blue sphere", the text encoder encodes the concepts *red*, *cube*, *blue*, and *sphere*. 

If the generator outputs a blue cube and a red sphere, the CLIP score will often be nearly identical to a generation that matched the prompt perfectly. The model registers the presence of all four concepts in the frame. It does not consistently verify which adjective belongs to which noun.

### Spatial relationships and prepositions

Prepositions are practically invisible to CLIP embeddings. Prompts like "a horse riding an astronaut" and "an astronaut riding a horse" map to remarkably similar vectors in the text space. 

In the image space, the vision encoder looks for visual features of horses and astronauts. If both are present and interacting, the dot product will be high regardless of who is on top of whom. If your research evaluates whether a model understands composition or spatial arrangement, CLIP score cannot answer that question for you.

### Counting and quantities

CLIP does not count reliably. A prompt asking for "three apples on a wooden table" will frequently score higher against an image showing five apples than against an image showing exactly three. More apples provide more visual evidence of the token "apple", which increases the activation in the vision encoder. The score rewards object density over numerical accuracy.

### Negation

Negative phrases in natural language fail in predictable ways. A prompt like "a bedroom with no television" will usually score higher against a bedroom that contains a prominent television than against one that does not. The text encoder activates on the token "television", and the image encoder finds visual evidence of a television. The word "no" does not reliably cancel the semantic weight of the noun that follows it.

## Testing the blind spots in code

You can observe these limitations directly in a few lines of Python using the Hugging Face `transformers` library. The following script calculates the raw cosine similarity between a single image and several conflicting prompts:

```python
import torch
from PIL import Image
from transformers import CLIPModel, CLIPProcessor

device = "cuda" if torch.cuda.is_available() else "cpu"
model = CLIPModel.from_pretrained("openai/clip-vit-base-patch32").to(device)
processor = CLIPProcessor.from_pretrained("openai/clip-vit-base-patch32")

image = Image.open("book_and_mug.png")

test_prompts = [
    "a book on the left and a coffee mug on the right",
    "a coffee mug on the left and a book on the right",
    "a blue book and a white coffee mug",
    "a white book and a blue coffee mug",
    "a desk with two books and no coffee mug",
]

inputs = processor(text=test_prompts, images=image, return_tensors="pt", padding=True).to(device)

with torch.no_grad():
    outputs = model(**inputs)
    
    image_embeds = outputs.image_embeds / outputs.image_embeds.norm(dim=-1, keepdim=True)
    text_embeds = outputs.text_embeds / outputs.text_embeds.norm(dim=-1, keepdim=True)
    
    similarities = (image_embeds @ text_embeds.T).squeeze(0)

for prompt, score in zip(test_prompts, similarities.tolist()):
    print(f"{score:.4f} -> {prompt}")
```

When you run this on real generations, you will often see that swapping "left" and "right" shifts the similarity score by less than 0.01. Swapping attribute colors produces similarly negligible differences. 

If your evaluation harness uses a 0.015 improvement in CLIP score to argue that one checkpoint or prompt formulation outperforms another, you might simply be measuring random variance or vocabulary bias rather than better image synthesis.

## Building a layered evaluation pipeline

Because CLIP score is computationally inexpensive, you do not need to abandon it. You just need to avoid using it in isolation. A more dependable evaluation setup splits the work across multiple specialized tools.

```text
                    Generated Image
                           │
         ┌─────────────────┼─────────────────┐
         ▼                 ▼                 ▼
     CLIP Score      Detection / VQA      Reference
    (Coarse Filter)   (Fine Details)     (Structure)
         │                 │                 │
         │                 │                 │
    Discards pure    Checks counts,      Checks edge /
    noise and bad     relations, and      pose fidelity
    concept misses    color bindings      against input
```

### 1. Keep CLIP as a coarse screening stage

Use CLIP score as a fast sanity check. If a generated image scores below a baseline threshold (for instance, below 0.20 on a standard ViT-B/32 setup), you can flag it as an outright failure without wasting more expensive evaluation compute on it.

### 2. Use visual question answering for relations and attributes

For properties that require compositional understanding, use a vision-language model (VLM) as an automated evaluator. Instead of computing an embedding distance, pass the image to the VLM and prompt it with targeted binary or multiple-choice questions:

- "What color is the cube on the left?"
- "Is the book on top of the desk? Answer yes or no."

Parsing structured answers from a small local VLM takes longer than computing a dot product, but it provides an interpretable verification of whether the visual elements actually satisfy the prompt's logical constraints.

### 3. Use open-vocabulary object detection for counts

If your evaluation suite tests whether the generator follows quantity instructions, pair the generator with an open-vocabulary detector like Grounding DINO. An automated script can count the number of returned bounding boxes above a confidence threshold. That gives you an explicit integer count rather than a vague similarity score that confuses object density with correctness.

### 4. Separate your benchmark by capability

Aggregating all test prompts into a single average score hides model strengths and weaknesses. A clean evaluation suite separates prompts into distinct buckets:

- Object presence (single nouns)
- Attribute binding (color-noun, texture-noun pairs)
- Spatial composition (prepositions and relative locations)
- Complex scenes (multiple objects interacting)

When you evaluate each bucket with the metric suited to that specific capability, your automated benchmarks stop lying to you.

## What is the lightest check that catches compositional failure?

Running a full vision-language model over thousands of images during training sweeps is too slow on modest hardware. CLIP score is fast enough, but blind to composition. 

I still wonder what the minimal, reliable middle ground looks like. Can we construct a lightweight verification model—perhaps a small cross-attention head trained explicitly on contrastive pairs of relational and binding errors—that runs almost as fast as a CLIP embedding check, without inheriting its bag-of-words blindness?
