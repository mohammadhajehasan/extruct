# extruct — المستخرج الأسطوري / Legendary Extractor v7.2.2

نظام استخراج ذكي للبيانات من الصور وملفات PDF باستخدام نماذج الذكاء الاصطناعي (رؤية + لغة)، مع مراجعة بشرية، وتصدير CSV/Excel، وتدقيق تلقائي.

An AI-powered data extraction system for images and PDFs (Vision + LLM), with human review, CSV/Excel export, and automatic auditing.

## المزايا / Features

- 🖼️ رفع الصور و PDF مع تحسين تلقائي للصورة (تطبيع، تدوير، قص)
- 🤖 استخراج جداول وعناصر عبر مزودات متعددة (Z.ai، OpenRouter، OpenAI، Gemini، DashScope، Groq، مخصص)
- 🔁 Failover تلقائي بين المزودات + إجماع (Consensus) + تحقق (Verifier)
- ⛔ زر «إلغاء الاستخراج» بجانب «استخراج الكل» لإيقاف الدفعة الجارية فوراً
- 🔄 زر «تحديث النظام»: يفحص أحدث إصدار على GitHub Releases ويحدّث نسخة سطح المكتب تلقائياً
- ✏️ محرر مراجعة بشري مع شبكة CSV قابلة للتعديل
- 📊 قياس أداء (Benchmark) وقاعدة معرفة (KB) وتدقيق (Audit)
- 🌙 واجهة Material Design بالعربية RTL مع وضع ليلي

## التقنيات / Tech Stack

- **Frontend**: Next.js 16 (App Router) + TypeScript + Tailwind CSS 4 + shadcn/ui
- **Backend**: FastAPI (Python) — خدمة استخراج مستقلة `mini-services/py-extractor`
- **Database**: Prisma ORM + SQLite
- **AI**: OpenAI-compatible Vision/LLM providers

## التشغيل / Getting Started

```bash
# 1) تثبيت الحزم (npm يعمل على Windows — bun غير مطلوب)
npm install            # أو: bun install

# 2) قاعدة البيانات (اختياري: الواجهة لا تستدعي Prisma وقت التشغيل)
npm run db:push

# 3) خدمة الاستخراج (FastAPI على المنفذ 8000)
cd mini-services/py-extractor
pip install -r requirements.txt
python -m uvicorn main:app --host 0.0.0.0 --port 8000
# أو من جذر المشروع:  npm run dev:py   (Windows)

# 4) الواجهة (منفذ 3000)
npm run dev
```

الأدوار عبر الوكيل: `/api/py/*` → `localhost:8000`

### Windows — ملاحظات تشغيل ملزمة

- **لا تستخدم `| tee dev.log` ولا صيغة `VAR=value cmd` في سكربتات npm**: على Windows يكون صدفة npm هي `cmd.exe` حيث `tee` غير موجود وصيغة المتغيرات غير مدعومة، فيتعطّل السكربت.
- لذلك يعتمد `npm run dev` على `scripts/dev.js` و`npm start` على `scripts/start-web.js` (يمرّران الخرج إلى الطرفية وإلى `dev.log`/`server.log` معاً عبر Node، وتعمل على Windows و Linux/macOS).
- `npm start` يحتاج بناءً أولاً: `npm run build` ثم `npm start` (يقرأ `.next/standalone/server.js`).
- تحقق سريع: `http://localhost:3000` للواجهة و`http://127.0.0.1:8000/api/health` للخدمة، والاتصال المباشر (الوكيل /api/py/ لم يعد مُستخدم).
- القدرات الاختيارية: OCR يحتاج Tesseract مثبتاً على النظام، والباركود يحتاج DLL الخاصة بـ zbar. عند غيابها يظهر `capabilities: { ocr:false, barcode:false }` في نقطة الصحة ويبقى النظام يعمل.

## الإعداد / Configuration

من تبويب **الإعدادات** داخل التطبيق:
1. اختر المزود (Provider) والصق مفتاح API الخاص بك
2. اضغط **حفظ المفتاح** (يُحفظ محليًا في المتصفح لكل مزود على حدة)
3. اختر النموذج من القائمة (سحب مباشر أو قائمة احتياطية)

> ⚠️ لا تُخزَّن المفاتيح على الخادم — تُحفظ في متصفحك فقط (localStorage).

## التحديث / Update

زر **تحديث النظام** في الترويسة:
1. يستعلم `GET /api/update/check` عن أحدث إصدار منشور على GitHub Releases ويقارنه بالإصدار الحالي (`core/version.py`).
2. إن وُجد أحدث يعرض نافذة بالحالي والأحدث وملاحظات الإصدار.
3. على **نسخة سطح المكتب**: `POST /api/update/apply` ينزّل مثبّت Windows من الإصدار الأحدث، ثم أمر Rust `install_update` يشغّله صامتاً ويغلق التطبيق.
4. على **الويب**: لا يمكن للخادم تحديث نفسه — يفتح زر التنزيل صفحة الإصدارات.

متغيرات اختيارية: `EXTRACTOR_UPDATE_API_URL` (مصدر بديل/للاختبار) · `EXTRACTOR_UPDATE_DRY_RUN=1` (تنزيل بلا تثبيت) · `EXTRACTOR_UPDATE_DOWNLOAD_DIR`.

## الأمان / Security (اختياري)

- `EXTRACTOR_API_TOKEN`: إن ضُبط، تشترط كل مسارات `/api/*` (عدا `/api/health`) ترويسة `X-API-Token`؛ الواجهة ترسلها من `NEXT_PUBLIC_EXTRACTOR_API_TOKEN` وقت البناء.
- حد معدل افتراضي 120 طلباً/دقيقة لكل عنوان: `EXTRACTOR_RATE_LIMIT_PER_MIN`.
- سقف جسم الطلب: `EXTRACTOR_MAX_BODY_MB` (افتراضي 64).
- حماية SSRF لـ`base_url`: تمنع الشبكات الخاصة وعناوين metadata (مع السماح بـ localhost لمزودات Ollama)؛ `EXTRACTOR_ALLOW_PRIVATE_URLS=1` للسماح بها.
- `EXTRACTOR_MAX_CONCURRENT_EXTRACT` (افتراضي 4): سقف عمليات الاستخراج المتزامنة.
- مجلد `mini-services/py-extractor/data/` غير متتبع في git (يحتوي بيانات تشغيل قد تكون شخصية).

## النشر على Render / Deploy

خدمتان (انظر `render.yaml`):
- `extruct` (FastAPI) → `https://extruct.onrender.com`
- `extruct-web` (Next.js) → `https://extruct-web.onrender.com`

نقاط حرجة (سبب أعطال النشر السابقة):
1. **`NEXT_PUBLIC_PY_BASE`** يجب أن يساوي عنوان الباك الفعلي `https://extruct.onrender.com/api`.
   لأنه يُحقن في حزمة المتصفح **وقت البناء**، فأي تغيير له يستلزم **إعادة بناء** (Manual Deploy)
   لا إعادة تشغيل. إن كان العنوان خاطئًا تظهر «فشل الاتصال بخدمة الاستخراج (404)» رغم أن الباك سليم.
2. لا تُضبط `PORT` يدويًا: Render يحقنها تلقائيًا وكل خدمة تربط عبر `$PORT`.
3. لا حاجة لخدمة Redis: الكود لا يستخدم `REDIS_URL` إطلاقًا.
4. على Render تكون `capabilities: {barcode:false, ocr:false}` (لا tesseract/libzbar)، لذا ترجع نقطة
   `mechanic/ocr_cross` رسالة «tesseract غير متوفر» ويتحول تجميع الباركود لطريقة التجاور.

### تشخيص سريع
- الواجهة تعمل؟ افتح `https://extruct-web.onrender.com/`
- الباك يعمل؟ افتح `https://extruct.onrender.com/api/health` (يجب أن يعيد `"ok":true` والـ17 وحدة)
- ما العنوان المضمَّن فعلًا في الواجهة؟ ابحث في حزم `/_next/static/chunks/*.js` عن `onrender.com`

## تطبيق سطح المكتب (Tauri / Rust) — نسخة Windows EXE

نسخة سطح المكتب تُغلّف نفس الواجهة (Next.js كتصدير ساكن `out/`) داخل **Tauri 2 (Rust + WebView2)**
بدلاً من Electron، مع خدمة الاستخراج Python مضمّنة كعملية خلفية (PyInstaller onedir) بجانب التطبيق:

- `src-tauri/` — تطبيق Rust: يختار منفذ `127.0.0.1` حر، يُشغّل `py-extractor.exe`، يمرّر
  `EXTRACTOR_DATA_DIR=%APPDATA%\com.mustakhrij.desktop\data`، ويحقن عنوان الخدمة في
  `window.__EXTRACTOR_BACKEND_URL__` قبل تحميل الصفحة. يُغلق الخلفية عند الخروج (أو تلقائياً إذا انهار التطبيق).
- `src/lib/extractor/api.ts` — يقرأ العنوان المحقون أولاً ثم `NEXT_PUBLIC_PY_BASE`.
- `mini-services/py-extractor/desktop_server.py` — نقطة إقلاع الخلفية لسطح المكتب (CORS لأصل Tauri + مراقب الأب).
- `mini-services/py-extractor/core/*` — تدعم `EXTRACTOR_DATA_DIR` لمجلد بيانات دائم قابل للكتابة.
- `scripts/build-desktop.js` — يبني Next كتصدير ساكن (`out/`).

### المتطلبات (مرة واحدة)
- Rust (stable-msvc) + Visual Studio Build Tools (C++)
- Python مع حزم `requirements.txt` و `pyinstaller`
- `npm install` (يتضمن `@tauri-apps/cli`)

### إعادة البناء
```powershell
# أمر واحد: يبني خدمة Python (PyInstaller onedir) → ينسخها لموارد Tauri → يبني الواجهة و EXE والمثبّت
powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1
```
تفاصيل ما يفعله السكربت:
1. `python -m PyInstaller ... --onedir --name py-extractor ... desktop_server.py` داخل `mini-services/py-extractor`
   (مع استثناءات للحزم الاختيارية الضخمة: pandas/pyarrow/scipy/torch/tensorflow/onnxruntime/matplotlib...).
2. نسخ `dist/py-extractor` إلى `src-tauri/binaries/py-extractor`.
3. `npx tauri build` (يشغّل `npm run build:desktop` تلقائياً ثم يترجم Rust ويصنع المثبّت).

الناتج: `src-tauri/target/release/bundle/nsis/Al-Mustakhrij_7.2.2_x64-setup.exe`
(ويمكن تشغيل `src-tauri/target/release/Al-Mustakhrij.exe` من مكانه مع مجلد `py-extractor/` المجاور).

> تنبيه: Tesseract (OCR) و zbar (الباركود) قدرات اختيارية تعتمد على وجود مكوّنات النظام؛ عند غيابها يعمل النظام
> ويظهر `ocr:false`/`barcode:false` في نقطة الصحة.

## البنية / Structure

```
src/app/                 # Next.js App Router
src/components/extractor # مكونات النظام
src/lib/extractor        # منطق الواجهة (store, api, failover)
mini-services/py-extractor  # خدمة الاستخراج FastAPI
prisma/                  # مخطط قاعدة البيانات
docs/                    # عقود API
```

---

© mohammadhajehasan
