# عقد API الموحد — نظام المستخرج الأسطوري v7.1 (المرجع الملزم للوكيلين)

> هذا العقد يحدد بدقة كل نقطة اتصال بين الواجهة (Next.js/React) وخدمة Python.
> أي تغيير يجب موافقة الطرفين وتوثيقه في worklog.md.

## 0) قواعد عامة
- خدمة Python: FastAPI على المنفذ **8000**، مجلد `mini-services/py-extractor/`.
- الواجهة تستدعي Python **مباشرة** بعنوان مطلق من `NEXT_PUBLIC_PY_BASE` (الافتراضي `http://127.0.0.1:8000/api`) — لا يوجد Proxy ولا `XTransformPort` (بنية قديمة حُذفت). CORS على الخدمة يسمح بمنشئ الواجهة (3000/3001/127.0.0.1).
- كل الاستجابات JSON بالشكل الموحد: `{ ok: boolean, ...data | { error: string, error_ar?: string, error_type?: string } }`.
- أخطاء التحقق (422) والأخطاء غير المتوقعة (500) تمر بنفس الشكل الموحد (لا `{"detail":[...]}`)، و500 يحمل مرجعاً عشوائياً `(مرجع XXXXXXXX)` مع تسجيل التفاصيل في سجل الخدمة فقط — **لا تسريب استثناء خام ولا أسرار** (safe_detail يحجب `sk-…`/`gsk_…`/`AIza…`/`Bearer …`/`key=…`).
- الصور تُنقل base64 **بدون** بادئة `data:image/...` (بيانات خام فقط) — الحقل اسمه `image_b64` دائماً (أو `images_b64: string[]`).
- إعدادات المستخدم (provider/base_url/model/api_key) تُرسل من الواجهة مع كل طلب استخراج؛ الخدمة **لا تحفظ المفاتيح أبداً** في أي ملف (بند 15.6).
- مزود خاص `"zai"` = المزود المجاني المدمج؛ خدمة Python توجّه الطلبات له إلى `http://127.0.0.1:3000/api/ai/vlm` عبر httpx.

## 1) Next.js route: `POST /api/ai/vlm` (يُنشأ من main agent)
Request: `{ image_b64: string, prompt: string, model?: string }`
Response: `{ ok: true, text: string }` | `{ ok: false, error: string }`
- يستخدم z-ai-web-dev-sdk `chat.completions.createVision` في السيرفر فقط.
- model الافتراضي: `"glm-4.5v"`.

## 2) نقاط نهاية خدمة Python (كلها تحت /api على المنفذ 8000)

### GET /api/health
→ `{ ok:true, service:"py-extractor", version:"7.1", modules:[...أسماء الوحدات], capabilities:{ barcode:bool, ocr:bool } }`

### POST /api/providers/models
Body: `{ base_url:string, api_key?:string, timeout?:number }`
- يستخدم openai SDK: `OpenAI(api_key or "ollama", base_url).models.list()`
- `free` حسب: ALWAYS_FREE_URLS=("http://localhost:11434/v1","https://api.groq.com/openai/v1") أو الاسم يحوي ":free" أو ينتهي "-free" أو تسعير OpenRouter صفر (model_extra.pricing.prompt==0 و completion==0).
- `vision` حسب VISION_HINTS=("vl","vision","gemini","gpt-4o","gpt-4.1","pixtral","llava","minicpm","internvl","molmo","claude-3").
- الفرز: مجاني أولاً ثم رؤيوي ثم الاسم.
→ `{ ok:true, models:[{name:string, free:bool, vision:bool}], source:"live" }`
عند الفشل: `{ ok:false, error:string, models:[...قائمة احتياطية مدمجة], source:"fallback" }`

### POST /api/providers/health (15.10.3 — المرونة الإقليمية)
Body: `{ base_url:string, api_key?:string, timeout?:number = 8 }`
- فحص توفر خفيف جداً: GET واحد على `{root}/models` عبر httpx مع ترويسة Authorization Bearer عند وجود مفتاح (بدون مفتاح لـ ollama).
- `suggested_model` = أول نموذج رؤيوي من قائمة الاستجابة (VISION_HINTS) أو أول معرف — best-effort.
- لا يُخزَّن أي شيء على القرص ولا يُسجَّل المفتاح إطلاقاً.
→ `{ ok:true, available:bool, status:int|null, error_type:string|null, error_ar:string|null, host:string, suggested_model:string|null }`

### POST /api/providers/health_batch (15.10.3)
Body: `{ providers:[{id:string, base_url:string, api_key?:string}], timeout?:number = 8 }`
- فحوص متوازية (asyncio.gather) — فشل عنصر لا يُسقط البقية (يظهر داخل نتيجته network_down/unknown).
→ `{ ok:true, results:{ <id>: نفس حمولة health الفردية } }`

### POST /api/providers/quota (فحص الرصيد + التوكنز لكل نموذج)
Body: `{ base_url:string, api_key?:string, timeout?:number = 8 }`
- OpenRouter: `GET {root}/auth/key` → remaining/limit/used بالدولار؛ وإن أعلن سقف توكنز (`remaining_tokens`/`total_tokens`) يظهر في `tokens.remaining`.
- بوابات new-api/one-api (مثل unorouter): `{origin}/v1/dashboard/billing/subscription` (السقف بالدولار، والسنت يُقسم على 100) + `/v1/dashboard/billing/usage`.
  السقف الرمزي الضخم (≥ 1e6 USD) يُعامَل «بلا سقف فعلي» — لا يُختلق رصيد متبقٍ.
- `tokens`: **عدّاد التطبيق المحلي**. كل استدعاء chat.completions يحمل `usage` فيُسجَّل في `data/token_usage.jsonl` (أرقام فقط — بلا نصوص أو مفاتيح أو صور)، ويُلخَّص عند الفحص:
  `{ since, calls, prompt_tokens, completion_tokens, total_tokens, estimated_calls, limit_tokens, remaining_tokens, models_with_limit, models:[{model,calls,prompt_tokens,completion_tokens,total_tokens,estimated_calls,limit_tokens,remaining_tokens,last_used}] }`
  البوابات أعلاه لا تعرض توكنز كل نموذج عبر مفتاح API (`/api/user/self`, `/api/log/self` ⇒ 401)، فالمصدر هو الاستجابات نفسها؛ وإن حذفت قناة حقل `usage` يُقدَّر من طول النص ويُعلَّم `estimated`.
- **الحصة الكاملة لكل نموذج**: البوابات لا تعلن سقف توكنز لا إجمالاً ولا لكل نموذج، لذلك تُحفظ الحصص التي يحدّدها المستخدم في `data/token_limits.json` (مفتاحها المضيف ثم اسم النموذج). عند وجود حصة: `limit_tokens` = الحصة، `remaining_tokens` = الحصة − المستهلك (لا يقل عن صفر)، ويُجمعان في أعلى الكتلة (`limit_tokens`/`remaining_tokens`/`models_with_limit`). بلا حصة يبقى الاثنان `null` مع توضيح في `remaining_note_ar` (لا تخمين).
- المتبقي من التوكنز الذي تعلنه البوابة (مثل OpenRouter) يظهر في `tokens.remaining` منفصلاً عن `tokens.remaining_tokens` المحسوب من الحصة المحلية.
→ `{ ok:true, remaining, limit, used, exhausted, status:"active"|"exhausted"|"unlimited"|"unsupported"|"error", currency, host, note_ar, tokens:{…} }`

### POST /api/providers/token_limit (الحصة الكاملة لكل نموذج)
Body: `{ base_url:string, model:string, limit_tokens?:int|null }`
- يضبط/يحذف حصة توكنز لنموذج (`null` أو `0` = حذف). تُحفظ محلياً فقط، ولا تُرسل لأي مزود.
- الغرض: إظهار «الحصة الكاملة / المستهلك / المتبقي» بدقة رغم أن البوابة لا تعلن سقفاً.
→ `{ ok:true, host:string, limits:{<model>:int}, tokens:{…نفس كتلة quota…} }`

### تصنيفات الأخطاء الموحدة (15.10.2) — error_type/error_ar
`error_type` ∈ `geo_blocked | auth_invalid | rate_limited | network_down | unknown` و`error_ar` رسالة عربية ملزمة تعرض كما هي:
- geo_blocked: «هذا المزود غير متاح بمنطقتك حالياً — جرّب مزوداً آخر أو نموذجاً محلياً» (403/451 أو "unsupported_country")
- auth_invalid: «مفتاح API غير صحيح أو منتهٍ — تحقق من الإعدادات» (401)
- rate_limited: «تجاوزت حد معدل الطلبات لدى المزود — انتظر قليلاً ثم أعد المحاولة» (429)
- network_down: «تعذر الوصول إلى المزود (مهلة أو اتصال مقطوع) — تحقق من الشبكة أو الرابط»
- unknown: «فشل غير متوقع لدى المزود»

### GET /api/enhance/profiles
→ `{ ok:true, profiles:[{id, name_ar, desc_ar, steps:[string]}] }`
المعرفات: `none | darken_clarity | manual_safe | strong_shadow | high_noise_safe | low_res | stamped | official_document`
(official_document = gray→shadow σ60→clahe_micro→close→stretch بلا sharpen حماية للأختام؛ darken_clarity = upscale→gray→shadow→clahe(≤1.2)→close(2×2)→micro-unsharp→stretch(2–98))

### POST /api/enhance
Body: `{ image_b64:string, profile:string }`
- Analyzer يقيس: blur (Laplacian var، عتبة 120)، contrast_std (عتبة 45)، skew_angle (>1°)، perspective، noise (>0.35)، dpi_est (<1600)، stamp_ratio (>0.5%).
- Planner يبني السلسلة من RULES مرتبة بالأولوية مع **سبب** لكل خطوة. profile=none يطبق stretch الختام فقط.
→ `{ ok:true, image_b64:string (المحسّنة), analysis:{...}, plan:[{step, reason_ar}], profile_used, elapsed_ms }`

### POST /api/pdf/parse
multipart/form-data: `file` + `dpi?` (دقة render صفحات المسح — 150/200/300). **`dpi` اختياري**: الغياب يأخذ الافتراضي من البيئة `PDF_RENDER_DPI` (200).
- الملف يُرفع بدقته الأصلية دائماً؛ `dpi` تتحكم بدقة render صفحات المسح فقط (النصية لا تتأثر).
- المستويات: 150 سريعة (~2x أسرع من 300) / 200 متوازنة (الافتراضية) / 300 عالية الدقة للنص الصغير.
- سقف الأمان `PDF_RENDER_MAX` (افتراضي 300): التجاوز يُثبَّت ويُعلَّن في `warning` — لا قصّ صامت.
- تقدير ذاكرة مسبق **على الصفحات المُصيَّرة فقط** (كشف نص/جداول رخيص أولاً): التجاوز ⇒ `{ok:false, error_type:"file_too_large", error_ar}`
  قبل أي render — اختر دقة أقل من الإعدادات ثم أعد الرفع. PDF نصي كامل يُقبل بأي دقة دون رفض.
- كشف مراحل: صفحة بلا نص = مسح يقيناً → render. نص + صورة/صور تغطي ≥60% من الصفحة وبلا رسومات متجهة (≥4) = مسح مع طبقة OCR → render كصورة. نص + رسومات متجهة ≥4 مع جداول find_tables → native. ما بقي (نص فقط) → text.
- PDF نصي (نص + جداول متجهة): صفحة `{kind:"native", index, tables:[[{cell}]]}` — بدقة 100% بلا نموذج.
- PDF نصي بلا جداول متجهة ولا صورة مسح: صفحة `{kind:"text", index, text:string}` — نصها كما هو، بدقة 100% بلا نموذج ولا render (يُعرض في «استخراج المحتوى» مباشرة).
- PDF ممسوح (بلا نص، أو صورة مسح مع طبقة OCR): `{kind:"image", index, image_b64 (JPEG q88), mime:"image/jpeg"}` بالدقة المختارة — تُضاف كصورة في تبويب الجداول ليستخرج النموذج جدولها.
- تحذير دقة منخفضة إن render_dpi<200، وتحذير سقف الصفحات (`PDF_MAX_PAGES`، افتراضي 60).
- سقف حجم الرفع (`PDF_MAX_UPLOAD_MB`، افتراضي 15): التجاوز ⇒ `file_too_large` بدل OOM ⇒ 503.
- ملف صورة غير PDF: صفحة واحدة kind=image.
- الرد يتضمن `render_dpi` الفعلية المستخدمة.
- حدود Render free: يُنصح `PDF_PARSE_WORKERS=2, PDF_MAX_PAGES=25` (صفحة A4@300dpi ≈ 26MB خام).
→ `{ ok:true, is_pdf:bool, pages:[...], warning?:string, render_dpi:int }`

### POST /api/extract
Body: `{ mode:"tables"|"mechanic"|"classify"|"verify"|"content",
        images_b64:[string], provider:string, model:string,
        base_url?:string, api_key?:string, merge?:bool, extra?:object }`
- استدعاء VL مع retry أسّي ×3 (1s,2s,4s) — `extra.timeout` (ثوانٍ) يحدد موعدها النهائي للطلب.
- `merge=true` يرسل كل الصور صفحات/أوجه مستند واحد (برومبت دمج)؛ `tables+merge` بلا خطة تقسيم بديلة (فشل قصّ المزود يتسرب كما هو).
- فشل المزود على صفحة واحدة في `tables` (بلا merge، error_type ∈ unknown/network_down/rate_limited) يشغّل الخطة البديلة:
  الصفحة كاملة → 3 أجزاء أفقية → كل جزء فاشل يُقسَّم نصفين — إعادة خياطة محلية بلا تصحيح، و`attempts` يزيد 1.
- provider=="zai": httpx POST إلى `http://127.0.0.1:3000/api/ai/vlm` بـ `{image_b64, prompt, model}` (أول صورة فقط للتصنيف).
- غير ذلك: openai SDK chat.completions مع `image_url: {"url": "data:image/jpeg;base64,"+b64}`.
  - **تحضير الصور (`core/modelimg.py`)** قبل الإرسال: كشف الصيغة الحقيقية من البايتات، تصحيح EXIF، تسطيح الشفافية على أبيض وRGB، autocontrast لطيف للمسح الباهت فقط، تصغير الضلع الأطول (1800px افتراضياً، و**1600px عند تعدد الصور**)، إعادة ترميز JPEG بجودة 84 (86 عند التعدد)، وسقوف حجم لكل صورة (0.6MB) وللرسالة (1.6MB) — لأن بوابات `:free` تُسقط المرفقات الثقيلة وترد «لا أرى صورة». ملاحظة ميدانية (26K0185): 1200px تُنتج `NO_TABLE` زائفاً على صفحات الجداول الكثيفة، و1600px تقرأ الصفوف بدقة.
  - **سلّم إعادة الإرسال**: إذا ردّ النموذج باعتذار «لا أرى المرفقات» تُعاد المحاولة تلقائياً بنسختين أصغر (1100px/q78 ثم 850px/q74) قبل إعلان `image_not_received`. وعند ردّ `NO_TABLE` على **صورة واحدة** يُعاد التحقق بنسختين: **أعلى دقة (1600px/q86)** — لأن التصغير يخفي أرقام الجداول — ثم نسخة صغيرة (900px/q74) لفحص «هل أسقطت البوابة المرفق؟».
  - **`tables+merge` بديل الصفحات**: وجود صفحة خطاب/نص حر داخل مجموعة الدمج يجعل النموذج يرد `NO_TABLE` للمجموعة كلها (مُجرَّب بكل الدقات والترتيبات). عندها تُستخرج كل صفحة على حدة ببرومبت «جزء من جدول»، وصفحة الخطاب تُسقط نفسها بـ`NO_TABLE`، ثم خياطة محلية (`stitch_table_parts`) بلا اختراع صفوف — مثال 26K0185: 3 صفحات (جدولان + خطاب) ⇒ 27 صفاً.
- البرومبتات:
  * tables: برومبت CSV حرفي — "انسخ الجدول كما هو مكتوب تماماً بدون أي تصحيح، أعد CSV فقط بفواصل، الخلية الفارغة تبقى فارغة، غير المقروء = UNCLEAR، غير المؤكد المرجَّح = UNCERTAIN:القيمة، حافظ على النص العربي كما هو."
  * mechanic: برومبت 7.4 حرفياً (JSON بالمفاتيح الـ13: vehicle_symbol, chassis_no, engine_no, engine_capacity, manufacture_date, category, plate_no, maker, model, fuel, governorate, passengers, type) — مع دمج وجهين عند توفر صورتين (اتحاد الحقول، تعارض → قيمة مع علم تعارض).
  * classify: تصنيف الصورة إلى واحدة: mechanic_card_front | mechanic_card_back | registration_statement | temp_driving_license | transfer_deed | table_document | unknown — أعد JSON `{label, confidence}`.
  * verify: مرور ثانٍ — أعِد JSON تصحيحات لكل حقل مع confidence HIGH/MED/LOW.
  * content: نقل نص حر حرفي بلا CSV ولا مفاتيح ثابتة. `extra.handwriting=true` يبدّل البرومبت لنسخة الخط اليدوي: قراءة متأنية حرفاً حرفاً مع استثمار سياق السطر، والغموض بشقّيه (`UNCLEAR` و`UNCERTAIN:القيمة`) — تُمرَّر عبر `/api/extract/failover` بحقل `handwriting` كذلك.
→ `{ ok:true, text:string, parsed?:any, attempts:int, model, elapsed_ms }`
- mechanic parsed = `{ fields:{<13 key>:string}, conflicts:[key...], face_values:[...] }`
- حراسات المخرجات (رفض نجاح زائف ⇒ ValueError): mechanic بحقول فارغة كلها، verify برد JSON غير قابل للتحليل، tables بنص اعتذار بلا أي فاصلة (شرح/اعتذار).
- `tables` لصفحة ليست جدولاً: البرومبت يطلب `NO_TABLE` صراحةً، ويوجد حكم بنيوي (`looks_like_table_rows`: عمودان+، عمود نمطي يغطي أغلب الصفوف، خلايا قصيرة لا فقرات) يرفض تمرير خطاب كشبكة وهمية.
  → `{ ok:false, error_type:"no_table", error_ar:"لم يتعرّف النموذج على جدول…" }` — لا صفوف مُختلقة، والواجهة تسجّله في الأفلاس وتُظهر شارة «فشل».
- عند فشل المزود (15.10): `{ ok:false, error:string, error_type:string, error_ar:string }` — المفتاح الخاطئ/الحظر الجغرافي يفشلان فوراً بلا استكمال retry ×3 (15.10.5).
- error_type الموحّدة تضم كذلك: `model_unsupported | consent_required | image_not_received | context_overflow`.
- `mode` غير معروف أو Payload ناقص (JSON غير صالح/ناقص) ⇒ 422 بالشكل الموحد `error_type:"validation"`.

### POST /api/extract/failover (15.10.5 — سلسلة التراجع)
Body: `{ mode:"tables"|"mechanic"|"classify"|"verify", images_b64:[string],
        chain:[{provider:string, model?:string, base_url?:string, api_key?:string}],
        timeout?:number = 120, consensus?:bool = false, concurrency?:int = 1 }`
- **تنفيذ متسلسل حقيقي بالترتيب** (لا متوازٍ): كل حلقة = استدعاء extract كامل.
  geo_blocked/network_down/unknown → التالي فوراً، rate_limited → انتظار 2s ثم التالي، auth_invalid → **توقف فوراً بلا انتقال صامت** — والبقية ليست تُجرَّب مكان المفتاح الخاطئ.
- الروابط بلا `api_key` **تُجرَّب** (لا استبعاد صامت) — إن فشلت يُصنَّف خطؤها ويُعلَّم كما هو.
- مهلة إجمالية: `deadline = الآن + max(30, timeout)` — حلقة تبدأ بعد المهلة تُسجَّل `error_type:"deadline"` لا تُجرَّب.
- نجاح أول يكفي عندما `consensus=false` (الأركان اللاحقة لا تُستدعى إطلاقاً).
- `consensus=true` (وmode ≠ tables): تجميع نتائج جميع الروابط الناجحة، تصويت لكل حقل `consensus.consensus_fields`، وكل صوت منسوب باسم حلقة `chain[i].provider` الحقيقي (لا مؤشر متجرّد).
→ نجاح بلا إجماع: `{ ok:true, text, parsed, attempts, model, elapsed_ms, used_provider, used_model, failover_log, attempts_detail }`
→ إجماع: `{ ok:true, text, parsed, review_count:int, attempts, model, used_provider:"p1, p2, …", used_model, failover_log, attempts_detail, elapsed_ms }`
→ مفتاح خاطئ: `{ ok:false, error_type:"auth_invalid", error, error_ar, failover_log:[…], attempts_detail }`
→ استنفاد السلسلة: `{ ok:false, error_type:"all_failed", error:"فشلت جميع مزودات السلسلة (N)", error_ar, attempts_detail:[{provider, error_type, error_ar, detail, elapsed_ms}], failover_log:[…] }` — تفصيل لكل مزود، لا رسالة عامة أبداً.
- ValueError (سلسلة فارغة/لا صور/mode غير معروف) → `{ ok:false, error:string }` كالعادة.

### POST /api/mechanic/group
Body: `{ items:[{label:string, image_b64:string}] }`
- group_faces_v2: مطابقة بالباركود (pyzbar) إن توفر، وإلا fallback التجاور (7.3 بأي ترتيب: أمامي+خلفي متجاوران = سجل، خلفي ثم أمامي مقبول، الفردي = سجل).
→ `{ ok:true, groups:[{category_ar:string, category_key:string, faces:[image_b64], method:"barcode"|"adjacency"}] }`

### POST /api/mechanic/validate
Body: `{ record:{ <field>:string } }`
- RULES: chassis_no (طول ≥11 أو ""/UNCLEAR)، passengers (أرقام)، manufacture_date (\d{4})، plate_no (^\d{1,2}/\d{3,6}$ — مخالفة = REVIEW "نمط لوحة غير معتاد" بلا رفض)، fuel ∈ {"بنزين","مازوت","غاز","كهرباء","هجين",""}، governorate ∈ قائمة المحافظات الـ15 + "".
- VIN check digit ISO 3779 (15.1): عمود جانبي فقط `chassis_no_vin_valid:bool` — **ممنوع منعاً باتاً تعديل قيمة chassis_no نفسها**.
- CONF map (O→0, I→1, l→1, S→5, B→8, Z→2, G→6) يُستخدم فقط لاقتراح في reasons وليس لتعديل القيمة.
→ `{ ok:true, fields:{ <field>:{ value:string, confidence:"HIGH"|"MED"|"LOW"|"REVIEW", reasons:[string_ar] } }, chassis_no_vin_valid?:bool }`
- القيم "" و "UNCLEAR" = LOW مع سبب "غير موجود/غير مقروء".

### POST /api/mechanic/ocr_cross
Body: `{ field:string, image_b64:string, vl_value:string }`
- 15.3: Tesseract whitelist "0123456789ABCDEFGHJKLMNPRSTUVWXYZ-/" للحقول الرقمية فقط (chassis_no, engine_no, plate_no, engine_capacity).
→ `{ ok:true, status:"HIGH"|"REVIEW"|"SKIPPED", ocr_value?:string, reason_ar?:string }`

### POST /api/consensus
Body: `{ results:[{ source:string, fields:{ <field>:string } }] }`
- تصويت لكل حقل: اتفاق كامل → HIGH؛ خلاف → REVIEW مع ذكر القيم.
→ `{ ok:true, fields:{ <field>:{ value, confidence, votes:[{source,value}] } }, review_count:int }`

### POST /api/benchmark
Body: `{ image_b64:string, models:[string], provider, base_url?, api_key? }`
- سباق جداول لكل نموذج (extract tables)، score لكل نتيجة (جودة تحليل CSV: عدد صفوف/خلايا غير فارغة/غياب أخطاء)، pairwise agreement matrix بين النماذج (نسبة تشابه الخلايا).
→ `{ ok:true, results:[{model, csv, cells:int, score:float, elapsed_ms}], agreement_matrix:{ "modelA|modelB": float }, winner:string, csv_report:string }`

### POST /api/export
Body: `{ kind:"tables"|"mechanic"|"content", format:"csv"|"xlsx"|"docx"|"pdf",
        headers:[string], rows:[[string]] }`
- CSV: `utf-8-sig`. XLSX: RTL، ترويسة fill `1F4E78` خط أبيض عريض، حدود، عرض أعمدة تلقائي، تجميد A2. kind=mechanic: ورقة موحدة + عمود الفئة والمصدر.
- DOCX (python-docx): جدول `Table Grid` RTL (`bidiVisual`)، ترويسة بلون `1F4E78` بخط أبيض عريض تتكرر عبر الصفحات، محاذاة يمين لكل الخلايا، صفحة أفقية تلقائياً عند >8 أعمدة.
- PDF (reportlab + خط Amiri المضمّن — رخصة OFL في `assets/fonts`): تشكيل عربي صحيح عبر `arabic_reshaper`+`bidi`، اتجاه أعمدة من اليمين، تظليل متناوب خفيف، ترويسة تتكرر عبر الصفحات، صفحة أفقية عند >6 أعمدة.
- صيغة غير مدعومة ⇒ `{ok:false, error:"صيغة غير مدعومة: …(المسموح: csv | xlsx | docx | pdf)"}`.
- **تحييد الصيغ** (أمني): أي خلية تبدأ `=`/`@`/Tab/CR أو `+`/`−` متبوعة بنص ⇒ CSV: بادئة `'`، XLSX: كتابة كنص صريح — DOCX/PDF لا تنفّذ صيغاً أصلاً (تُعرض كما هي).
- الواجهة تمرر القيم بعد إزالة بادئة `UNCERTAIN:` (خلايا التدقيق لا تُصدَّر بعلاماتها — `UNCLEAR` تبقى لتظهر في الملف بحاجة تدقيق) في كل الصيغ الأربع.
- **kind=content**: صفوف `[المصدر, المحتوى]` لنافذة «استخراج المحتوى». العلامة `UNCERTAIN` تُزال من الملف **أينما وردت** (وسط السطر أيضاً عبر `strip_uncertain_anywhere`) لا في بدايته فقط؛ `UNCLEAR` تبقى.
Response: ملف ثنائي مباشر مع `Content-Disposition` (الواجهة تحوله Blob لتحميل).
→ ملف: `tables_<ts>.csv|xlsx|docx|pdf` أو `mechanic_<ts>.csv|xlsx|docx|pdf` أو `content_<ts>.csv|xlsx|docx|pdf`

### POST /api/merge
Body: `{ rows:[[string]], headers?:[string], mode:"boundary"|"global" }`
- Merger: تطبيع عربي→لاتيني للمقارنة، كشف تكرار صفوف، إبقاء الترتيب.
→ `{ ok:true, rows:[[string]], removed:int }`

### GET /api/kb/stats   |   POST /api/kb/learn   |   POST /api/kb/fewshot
- learn Body: `{ scope:"tables"|"mechanic", field:string, wrong:string, right:string, context?:string }` → `{ ok:true, entry_count:int }`
- fewshot Body: `{ field:string, wrong?:string }` → `{ ok:true, shots:[{wrong,right,count}] }` (أقرب التصحيحات للعرض)
- stats → `{ ok:true, entries:int, by_field:{field:count}, chains:[سلاسل ناجحة] }`

### GET /api/audit?limit=50
→ `{ ok:true, entries:[{ts, action, target, model?, details}] }` (تُكتب تلقائياً من extract/export/enhance/benchmark/learn)

### GET /api/glossary
→ `{ ok:true, fuel:[...], governorates:[...], categories:[{key, name_ar, faces:int, rule_ar}], fields:[{key, label_ar}] }`

## 3) حالات الاستخدام الأساسية من الواجهة
1. الجداول: رفع صور/PDF → (اختياري) pdf/parse أو تعديل بالمحرر → enhance → extract(mode=tables) → عرض CSV كشبكة → export.
2. الميكانيك: رفع وجوه → classify كل صورة (تأكيد بصري) → mechanic/group → extract(mode=mechanic) لكل مجموعة → mechanic/validate لكل سجل → عرض جدول الـ13 حقل + عمودا الفئة والمصدر → review للـREVIEW → export.
3. مقارنة: benchmark → عرض درجات + مصفوفة التوافق + فائز 🏆 → اعتماد النموذج → تنزيل تقرير CSV.
4. التدقيق: عرض عناصر REVIEW/MED من آخر جلسة (تُحفظ في store الواجهة) مع الصورة المكبرة → تصحيح يدوي → kb/learn.
5. الإعدادات: provider/base_url/api_key/model + جلب النماذج (تلقائي بعد 700ms من إدخال المفتاح + زر 🔄) + free_first + فلتر رؤيوي فقط + البروفايلات + dpi.

## 4) مخزن الواجهة (zustand) — الحالات المشتركة
مفتاح التخزين: `legendary-extractor-settings` ( persist، لا مفاتيح API تُرسل لأي طرف غير المزود المختار).
- settings: { provider:"unorouter", model, baseUrl, providerKeys:{provider:apiKey} (محلي فقط), freeFirst, visionOnly, profile, dpi } + providerStatuses (فحص الصحة).
- models: [{name, free, vision}] + fetching state
- images: [{ id, name, dataUrl(الأصل), ops:[...] (مكدس غير إتلافي), sourceType:"file"|"pdf_page", sourceFile?, sourcePage?, native? }]
- tableResults: [{ id, imageId, imageName, imageDataUrl, csv, rows, model, elapsed_ms }]
- failures: [{ imageId, mode, error, error_ar?, error_type?, error_detail?, attempts_detail?:[{provider, error_ar, error_type?}], timestamp, imageDataUrl?, imageName?, faceB64s? }]
- mechanicRecords: [{ id, category_key, category_ar, faces:[dataUrl], fields:{13}, vin_valid?, flags:{field:{confidence,reasons[]}} }]
- reviewQueue: [{ id, scope, field, value, confidence, reasons, imageId? }]
- benchmark: { running, results, agreement_matrix, winner }

## 5) ملاحظات ملزمة
- مبدأ "انقل ولا تصحّح": لا يوجد أي تصحيح صامت للقيم المستخرجة في أي طرف.
- مبدأ "الغموض يُعلَّم": كل قيمة غير واثقة → REVIEW ولا تُخمَّن.
- اصطلاح خلايا الجداول (حراس دقة): `UNCLEAR` = غير مقروء إطلاقاً (أو شرطة منفردة `----`/`—` تُطبَّع إليها)، `UNCERTAIN:القيمة` = مرجَّح غير مؤكد — كلاهما يُعرض أحمر قابلاً للتحرير قبل التصدير، وتُزال بادئة `UNCERTAIN:` فقط عند التصدير/الدمج (بلا علامات في الملف النهائي).
- **مؤشر الدقة الظاهر للمستخدم** (`src/lib/extractor/accuracy.ts`): `100 × (1 − (UNCLEAR + 0.5×UNCERTAIN) / الإجمالي)` على الوحدات غير الفارغة (خلايا جدول / أسطر نص / حقول ميكانيك). يُعرض بعلامة `≈` (شارة خضراء ≥98، كهرمانية ≥90، حمراء دونها) ويُحدَّث لحظياً عند تصحيح المستخدم. **ليس** مطابقةً مع أصل مرجعي: يقيس ما علّمه النموذج كغير مؤكد فقط، لذا قد يبالغ في التفاؤل — خصوصاً الخط اليدوي حيث قد لا يعلّم النموذج كل خطأ. التلميح يوضح ذلك صراحةً.
- مكدس المحرر غير إتلافي: ops تُطبَّق لحظة الاستخراج فقط، الأصل سليم دائماً (canvas في الواجهة).
- كل الأزرار أثناء العمليات الطويلة: disabled + Progress/spinner حقيقي.
- الواجهة عربية RTL بالكامل، خط عربي (Cairo أو Tajawal)، ألوان محايدة + accent أخضر زمردي/كهرماني — ممنوع الأزرق/النيلي.
- Footer ثابت أسفل الشاشة (min-h-screen flex flex-col + mt-auto).
