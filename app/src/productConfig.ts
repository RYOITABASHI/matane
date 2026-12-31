// Replace this draft with the approved terms and bump its version before release.
export const DRAFT_TERMS_VERSION = 'draft-1';
export const AI_PERSONA_DISCLOSURE = '会話の相手はAIが生成したペルソナです。実在する人物の本人ではありません。';
export const SUPPORT_CONTACT = {
  email: 'info@rebuildfactoryz.com',
  placeholder: true,
};

/**
 * Rights-holder / data-subject report route. User-created personas are private (on the device only),
 * and the draft terms forbid creating or publishing a persona that infringes a third party's rights.
 * Complaints are handled by takedown (owner decision 2026-12-30: no separate lawyer review).
 */
export const RIGHTS_REPORT = {
  title: 'ご本人・権利者の方へ（権利侵害の申告）',
  notice: 'このアプリで作られた人格は、作成した利用者の端末内だけに保存され、既定で非公開です。第三者の権利を侵害する人格の作成・公開は利用規約で禁止しています。ご本人または権利者の方からの申告を受け付け、確認のうえ削除などの対応をします。',
  ownerNotice: '申告を受けた人格は、作成した利用者がプロフィール画面の「削除」から端末内の性格・材料・会話履歴ごと消せます。',
  subject: '権利侵害の申告',
  body: [
    '申告者のお名前・ご連絡先：',
    'ご本人／権利者／代理人の別：',
    '対象となる人格の名前・内容：',
    '侵害されている権利と理由：',
    '希望する対応（削除など）：',
  ].join('\n'),
};

export function rightsReportMailto(): string {
  const query = `subject=${encodeURIComponent(RIGHTS_REPORT.subject)}&body=${encodeURIComponent(RIGHTS_REPORT.body)}`;
  return `mailto:${SUPPORT_CONTACT.email}?${query}`;
}
