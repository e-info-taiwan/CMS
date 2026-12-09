// Rules adapted from TNF-einfo/einfo-editor/style_check.py (MIT).
// Copyright (c) 2026 環境資訊中心 Environmental Information Center.
// See third-party/einfo-editor-LICENSE.txt. Report only; never rewrite content.
const variants: string[][] = [
  ['臺', '台'],
  ['溼', '濕'],
  ['秘', '祕'],
  ['裏', '裡'],
  ['峯', '峰'],
  ['汙', '污'],
  ['規畫', '規劃'],
  ['周末', '週末'],
  ['保特瓶', '寶特瓶'],
  ['饑餓', '飢餓'],
  ['飢荒', '饑荒'],
  ['風吹沙', '風吹砂'],
  ['嚐', '嘗'],
  ['佔', '占'],
  ['上周', '上週'],
  ['下周', '下週'],
  ['本周', '本週'],
  ['每周', '每週'],
  ['周休', '週休'],
  ['週邊', '周邊'],
  ['週圍', '周圍'],
  ['週遭', '周遭'],
  ['週全', '周全'],
  ['週到', '周到'],
  ['週年', '周年'],
  ['週知', '周知'],
]
const typos: string[][] = [
  ['再接再勵', '再接再厲'],
  ['按步就班', '按部就班'],
  ['迫不急待', '迫不及待'],
  ['一股作氣', '一鼓作氣'],
  ['美崙美奐', '美輪美奐'],
  ['談笑風聲', '談笑風生'],
  ['世外桃園', '世外桃源'],
  ['默守成規', '墨守成規'],
  ['好高鶩遠', '好高騖遠'],
  ['穿流不息', '川流不息'],
  ['出奇不意', '出其不意'],
  ['迫在眉捷', '迫在眉睫'],
  ['金榜提名', '金榜題名'],
  ['走頭無路', '走投無路'],
  ['變本加利', '變本加厲'],
  ['名不符實', '名不副實'],
  ['濫芋充數', '濫竽充數'],
  ['既使', '即使'],
  ['渡假', '度假'],
  ['一昧', '一味'],
  ['相形見拙', '相形見絀'],
  ['針貶', '針砭'],
  ['煩燥', '煩躁'],
  ['義不容遲', '義不容辭'],
  ['記憶尤新', '記憶猶新'],
  ['迫不得以', '迫不得已'],
  ['不加思索', '不假思索'],
  ['一愁莫展', '一籌莫展'],
  ['破斧沉舟', '破釜沉舟'],
]
export function editorialStyle(title: string, text: string) {
  const findings: Array<{
    field: string
    offset: number
    length: number
    original: string
    suggestion: string
    kind: string
  }> = []
  let omitted = 0
  for (const [field, value] of [
    ['title', title],
    ['text', text],
  ]) {
    if (!/[一-鿿]/.test(value)) continue
    const masked = value.replace(
      /「[^」]*」|『[^』]*』|《[^》]*》|〈[^〉]*〉|https?:\/\/\S+/g,
      (match) => '□'.repeat(match.length)
    )
    const add = (
      offset: number,
      length: number,
      suggestion: string,
      kind: string
    ) => {
      if (findings.length >= 90) {
        omitted++
        return
      }
      findings.push({
        field,
        offset,
        length,
        original: value.slice(offset, offset + length),
        suggestion,
        kind,
      })
    }
    for (const [kind, pairs] of [
      ['style', variants],
      ['spelling', typos],
    ] as const) {
      for (const [original, suggestion] of pairs) {
        let start = 0
        while ((start = masked.indexOf(original, start)) !== -1) {
          add(start, original.length, suggestion, kind)
          start += original.length
        }
      }
    }
    for (const match of masked.matchAll(/[Ａ-Ｚａ-ｚ０-９]+|％/g))
      add(
        match.index ?? 0,
        match[0].length,
        match[0].normalize('NFKC'),
        'style'
      )
    for (const match of masked.matchAll(
      /(?<=[一-鿿])[,!?;:]|[,!?;:](?=[一-鿿])/g
    ))
      add(
        match.index ?? 0,
        1,
        (
          { ',': '，', '!': '！', '?': '？', ';': '；', ':': '：' } as Record<
            string,
            string
          >
        )[match[0]],
        'style'
      )
    for (const match of masked.matchAll(
      /\b(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b/g
    ))
      add(
        match.index ?? 0,
        match[0].length,
        `${match[1]}年${Number(match[2])}月${Number(match[3])}日`,
        'review'
      )
  }
  return {
    findings,
    omitted,
    changed: false,
    offsetUnit: 'UTF-16',
    reviewNotes: [
      '僅提供編輯用字建議，需人工確認；不自動改稿。',
      '引號、書名號及網址內文字保留原樣。',
      '在／再、的／得／地、專有名詞與引述正確性仍需人工檢閱。',
    ],
  }
}
