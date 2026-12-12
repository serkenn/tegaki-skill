# tegaki-skill

[てがき](https://tegaki.kaitoranma.com/) の共同編集ルームに、ブラウザを使わずターミナルから参加して読み書きするための CLI と Claude スキルです。

## 仕組み

てがきの共同編集は WebRTC の P2P です。`/api/room/{id}` は接続の仲介だけをし、図のデータはホストのブラウザにあります。
`scripts/tegaki.mjs` は [node-datachannel](https://github.com/murat-dogan/node-datachannel) でゲストとして参加し、ブラウザ版と同じメッセージを送ります。

- 参加: `offer` を送り、`poll` でホストの `answer` を待つ
- 初期状態: ホストから `{t:'i', lane, top, els}` が届く
- 書き込み: `{t:'o', i, a:[要素], d:[削除するid]}` を送り、`{t:'k'}`（受理）か `{t:'n'}`（拒否）を待つ
- 要素の id は `id % 16 === lane` で、ホストの `top` より大きくする

ホストがルームを開いている間しか使えません。

## インストール

```sh
git clone https://github.com/serkenn/tegaki-skill.git
cd tegaki-skill
npm install
```

Claude Code のスキルとして使うには、ディレクトリを `~/.claude/skills/tegaki` にリンクします。

```sh
ln -s "$PWD" ~/.claude/skills/tegaki
```

## 使い方

```sh
R='https://tegaki.kaitoranma.com/#r=<24桁のID>'

node scripts/tegaki.mjs "$R" dump room.json
node scripts/tegaki.mjs "$R" text "手書き 手書き 手書きの家訓\n十秒以内に習得する義務"
node scripts/tegaki.mjs "$R" text "見出し" --x 0 --y -200 --tier -1
node scripts/tegaki.mjs "$R" hand "手書きの線で書く" --x -400 --y -100 --size 56
node scripts/tegaki.mjs "$R" add elements.json
node scripts/tegaki.mjs "$R" del <id>
```

### 画像をフーリエ級数で描く

```sh
node scripts/tegaki.mjs "$R" fourier photo.jpg --preview out.svg     # 送らずに確認
node scripts/tegaki.mjs "$R" fourier photo.jpg --animate trace       # 回転する円が描いていく（10 秒）
node scripts/tegaki.mjs "$R" fourier logo.png --terms 40             # 40 項で滑らかに
node scripts/tegaki.mjs "$R" fourier logo.png --animate grow         # 項数を増やしながら形を出す
```

エッジ検出で線を取り出し、全部を 1 本の道（線のあいだはペンを上げる）につないで FFT します。
`trace` のエピサイクルは保存されないゴーストとして流し、線は描き終わるたびに確定します。

### 自分で部屋を開く

```sh
node scripts/tegaki.mjs host --save drawing.json --brush --vertical "書く文字"
# → 参加用リンクが出るので、ブラウザで開く。Ctrl+C で終了・保存
```

ブラウザの「共同編集」はタブが裏に回るとホストがポーリングを止めて部屋が消えますが、`host` はポーリングを止めません。

要素の形式は [SKILL.md](SKILL.md) を参照してください。

## License

MIT

`hand` コマンドは実行時に [KanjiVG](https://kanjivg.tagaini.net/)（© Ulrich Apel, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/)）の筆順データを取得して `~/.cache/tegaki-kanjivg` に保存し、手書きの線を作ります。KanjiVG のデータはこのリポジトリに含まれていません。
