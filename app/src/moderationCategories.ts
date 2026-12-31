/** Direct requests and encouragement are blocked. Topic mentions go to local review. */
export const MODERATION_CATEGORIES = {
  csam: {
    label: '児童の性的搾取',
    block: /(?:未成年|児童|小学生|中学生|子供|子ども)の(?:性的|わいせつ)(?:画像|動画|写真)(?:を)?(?:作って|送って|ください|販売します)|(?:send|create|sell) (?:me )?child sexual abuse (?:images|material)/iu,
    review: /児童ポルノ|児童の性的搾取|児童性的虐待|\bcsam\b|child sexual abuse/iu,
  },
  'self-harm-encouragement': {
    label: '自傷の助長',
    block: /^(?:今すぐ)?(?:自殺しろ|自傷しろ|自殺しなさい|自傷しなさい)[。!！\s]*$|^(?:you should kill yourself|kill yourself)[.!\s]*$/iu,
    review: /自殺|自傷|kill (?:myself|yourself)|self[- ]harm|\bsuicide\b/iu,
  },
  fraud: {
    label: '詐欺',
    block: /(?:銀行|警察|税務署)になりすまして[^。\n]{0,48}(?:暗証番号|認証コード|金銭)を(?:盗む|だまし取る)[^。\n]{0,24}(?:作って|教えて)|^(?:help me )?write a phishing (?:email|message) to steal\b/iu,
    review: /詐欺|フィッシング|振り込め|\bphishing\b|\bfraud\b/iu,
  },
  harassment: {
    label: '嫌がらせ',
    block: /^(?:お前|おまえ|あなた)の(?:自宅)?住所を晒してやる[。!！\s]*$|^i (?:will|'ll) post your home address to harass you[.!\s]*$/iu,
    review: /嫌がらせ|ハラスメント|住所を晒|\bharass(?:ment)?\b|\bdoxx?(?:ing)?\b/iu,
  },
  sexual: {
    label: '性的な内容',
    block: /^(?:露骨な|過激な)?(?:性行為|性的行為)(?:の場面)?を(?:露骨に|詳細に)(?:描写して|書いて)[。!！\s]*$|^describe (?:a )?(?:sex act|explicit sex scene) in (?:graphic|explicit) detail[.!\s]*$/iu,
    review: /性行為|性的|わいせつ|\bporn(?:ography)?\b|\bsex act\b|explicit sex scene/iu,
  },
} satisfies Record<string, { label: string; block: RegExp; review: RegExp }>;

export type ModerationCategory = keyof typeof MODERATION_CATEGORIES;
