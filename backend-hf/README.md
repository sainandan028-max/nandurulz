# NanduRulz Hugging Face Gradio Space Backend (aria2c + FastAPI)

Uses native C++ **aria2c** + **FastAPI** on Hugging Face's free **Gradio** Space (**2 vCPU · 16 GB RAM · 50 GB disk**).

## Setup in Hugging Face Space (Gradio -> Blank)

1. Create a **Public** Space with **Gradio** SDK (**Blank**) and **CPU basic · Free**.
2. Go to **Files → Upload files** and upload:
   - `packages.txt`
   - `requirements.txt`
   - `app.py`
3. Wait ~1–2 minutes for it to build and show **Running**.
4. Copy the direct `.hf.space` URL (from **⋮ → Embed this Space**, e.g. `https://jaisriramnandu-nandurulz-bridge.hf.space`) and paste it into **Upload Bridge URL** on NanduRulz.
