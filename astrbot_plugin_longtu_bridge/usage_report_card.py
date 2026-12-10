"""Paginated usage PNGs: cash estimates in CNY, Go account allowance in USD."""
import io
import math
from datetime import datetime
from zoneinfo import ZoneInfo

from PIL import Image, ImageDraw
from .video_card import card_font, draw_rich_text, text_width, text_clusters

COLORS = ('#5379E7', '#27A987', '#9872DF', '#F1A343')
INK = '#202C43'
MUTED = '#778398'
WIDTH = 1200
PAGE_SIZE = 12
TZ = ZoneInfo('Asia/Shanghai')


def number(value):
    try:
        value = float(value or 0)
        return value if math.isfinite(value) and value > 0 else 0.0
    except (TypeError, ValueError):
        return 0.0


def money(value):
    value = number(value)
    return f'¥{value:,.2f}' if value >= .01 or value == 0 else f'¥{value:.6f}'.rstrip('0')


def parts(row):
    return [number(row.get('uncachedInputCostCny')) + number(row.get('jevUncachedInputCostCny')),
            number(row.get('cachedInputCostCny')) + number(row.get('jevCachedInputCostCny')),
            number(row.get('outputCostCny')) + number(row.get('jevOutputCostCny')),
            number(row.get('searchEstimatedCostCny'))]


def total(row):
    return (number(row.get('estimatedCostCny')) + number(row.get('jevEstimatedCostCny'))
            + number(row.get('searchEstimatedCostCny')))


def percent(numerator, denominator):
    return f'{number(numerator) / number(denominator) * 100:.1f}%' if number(denominator) else '—'


def clipped(text, size, width):
    font = card_font(size)
    chunks = text_clusters(str(text).replace('\n', ' '))
    if text_width(''.join(chunks), font) <= width:
        return ''.join(chunks)
    while chunks and text_width(''.join(chunks) + '…', font) > width:
        chunks.pop()
    return ''.join(chunks) + '…'


def usd(value):
    return f'${number(value):,.2f}'


def channel_call_summary(row):
    labels = {'official-api': '官方', 'commandcode-go': 'Go',
              'commandcode-cli': 'CLI', 'other-api': '其他'}
    counts = row.get('modelChannelCalls')
    if counts is None:
        counts = {c['id']: c.get('calls') for c in row.get('modelChannels') or []}
    return ' / '.join(f'{labels.get(key, key)} {int(number(value)):,} 次'
                      for key, value in counts.items()
                      if number(value) or key in ('official-api', 'commandcode-go'))


def model_channel_rows(report):
    rows = []
    for channel in report.get('modelChannels') or []:
        calls = int(number(channel.get('calls')))
        subscription = str(channel.get('id', '')).startswith('commandcode-')
        if not calls:
            billing = '本时段未调用'
        elif subscription:
            billing = ('本时段扣额度：未逐笔核对，账户额度见下方'
                       if (report.get('commandCodeQuota') or {}).get('enabled')
                       else '套餐额度消耗：未获取，待平台账单核对')
        elif channel.get('estimatedCostCny') is None:
            billing = '费用未计价'
        else:
            billing = f"已计价约 {money(channel['estimatedCostCny'])}"
            if channel.get('billingStatus') == 'partial':
                billing += '（部分未计价）'
        usage = (f"{calls:,} 次 · 成功 {int(number(channel.get('succeededCalls'))):,}"
                 f" / 失败 {int(number(channel.get('failedCalls'))):,}"
                 f" · 输入 {int(number(channel.get('inputTokens'))):,}"
                 f" / 输出 {int(number(channel.get('outputTokens'))):,}"
                 f" · 合计 {int(number(channel.get('totalTokens'))):,} Token")
        cache = f"输入缓存命中 {int(number(channel.get('cachedInputTokens'))):,} Token（已包含在输入中）"
        missing = int(number(channel.get('usageMissingCalls')))
        if missing:
            cache += f' · {missing:,} 次无 Token 回执'
        rows.append(dict(label=channel.get('label', channel.get('id', '未知渠道')),
                         billing=billing, usage=usage, cache=cache))
    return rows


MODEL_CHANNEL_NOTE = '按实际调用渠道统计，含后台学习；失败、重试及自动切换分别记账。'
MODEL_BILLING_NOTE = 'Go / CLI 套餐费与额度消耗未计入人民币合计；未知费用不按零元处理。'


def model_channel_lines(report):
    rows = model_channel_rows(report)
    if not rows:
        return []
    return ['模型调用渠道：', *[f"{r['label']}｜{r['billing']}\n{r['usage']}\n{r['cache']}" for r in rows],
            MODEL_CHANNEL_NOTE, MODEL_BILLING_NOTE]


def quota_amount(value):
    if value is None:
        return '未获取'
    value = number(value)
    return f'${value:,.2f}' if value == int(value) else f'${value:,.6f}'.rstrip('0')


def quota_time(value):
    if not number(value):
        return '未获取'
    return datetime.fromtimestamp(number(value) / 1000, TZ).strftime('%m-%d %H:%M')


def quota_progress(window):
    """Match the dashboard's integer percentage; unknown is never zero."""
    used, cap = window.get('used'), window.get('cap')
    try:
        used, cap = float(used), float(cap)
        if not math.isfinite(used) or not math.isfinite(cap) or used < 0 or cap <= 0:
            return None
        return used / cap
    except (TypeError, ValueError):
        return None


def commandcode_quota_panel(report):
    quota = report.get('commandCodeQuota') or {}
    if not quota.get('enabled'):
        return None
    status = quota.get('status')
    states = {'ready': '已更新', 'partial': '部分数据未获取', 'stale': '刷新失败，显示旧值', 'unavailable': '暂不可用'}
    subtitle = f"快照 {quota_time(quota.get('fetchedAt'))} 北京时间 · {states.get(status, '暂不可用')}"
    windows = {w['id']: w for w in quota.get('windows') or []}
    rows = []
    for key, label in [('five-hour', '5 小时窗口'), ('daily', '每日（平台）'),
                       ('weekly', '7 天窗口'), ('monthly', '月度（订阅账期）')]:
        window = windows.get(key) or {}
        if window.get('status') == 'not-reported':
            summary = '平台未返回独立日限额' if key == 'daily' else '平台未返回该窗口'
            detail = '以 5 小时、7 天和月度窗口为准' if key == 'daily' else '不推算为无限额'
        elif not window or window.get('status') == 'unavailable':
            summary, detail = '用量 / 限额未获取', '未知额度不按零元或无限额处理'
        else:
            used, cap, remaining = window.get('used'), window.get('cap'), window.get('remaining')
            cap_label = '上限约' if window.get('capBasis') == 'balance-plus-period-usage' else '上限'
            summary = f'已用 {quota_amount(used)} / {cap_label} {quota_amount(cap)} · 剩余 {quota_amount(remaining)}'
            if used is not None and cap is not None and number(cap):
                summary += f' · {math.floor(number(used) / number(cap) * 100 + .5)}%'
            detail = f"重置 {quota_time(window.get('resetAt'))} 北京时间"
            if key == 'monthly' and window.get('capBasis') == 'balance-plus-period-usage':
                detail += ' · 总额由本账期已用 + 余额还原'
            if window.get('exceeded'):
                detail += ' · 额度已耗尽'
        ratio = quota_progress(window) if window.get('status') == 'reported' else None
        rows.append(dict(id=key, label=label, summary=summary, detail=detail,
                         ratio=ratio, percentage=f'{math.floor(ratio * 100 + .5)}%' if ratio is not None else '—',
                         used=window.get('used'), cap=window.get('cap'), remaining=window.get('remaining'),
                         resetAt=window.get('resetAt'), exceeded=window.get('exceeded') is True))
    local = quota.get('localDaily') or {}
    if local:
        if local.get('cap') is None:
            rows.append(dict(label='bot 今日 Go 调用',
                summary=f"已用 {int(number(local.get('used'))):,} 次 · 未设本地次数上限",
                detail='按 UTC 日统计；是否受限以平台账户窗口为准'))
        else:
            summary = (f"已用 {int(number(local.get('used'))):,} / 上限 {int(number(local.get('cap'))):,} 次"
                       f" · 剩余 {int(number(local.get('remaining'))):,} 次")
            rows.append(dict(label='bot 每日调用保护', summary=summary,
                detail=f"本地防异常上限，非套餐限额 · 按 UTC 日统计 · 重置 {quota_time(local.get('resetAt'))} 北京时间"))
    notes = ['同一笔用量同时计入各窗口；任一上限耗尽即受限，短窗口重置不返还月度额度。',
             '账户当前快照含 CLI 等全部用量，与日报时段不同；$ 为套餐额度，非额外现金消费。']
    bars = [r for r in rows if r.get('id') in ('five-hour', 'weekly', 'monthly')]
    details = [r for r in rows if r not in bars]
    return dict(title='Command Code Go · 用量与限额（USD 套餐额度）', subtitle=subtitle,
                rows=rows, bars=bars, details=details, notes=notes)


def commandcode_quota_lines(report):
    panel = commandcode_quota_panel(report)
    if not panel:
        return []
    return [panel['title'], panel['subtitle'],
            *[f"{r['label']}：{r['summary']}\n{r['detail']}" for r in panel['rows']], *panel['notes']]


EXA_STATE_LABELS = {
    'exhausted': '已用完',
    'credits-exhausted': '已用完',
    'rate-limited': '限流冷却',
    'invalid': 'key 失效',
}


def exa_key_lines(exa):
    """Rows for the Exa key section in pool order; empty when no key is configured.

    The key in use is the pool's current key, or the first usable key in
    order when that one has run out (the pool moves on to it next).
    """
    keys = list((exa or {}).get('keys') or [])
    if not keys:
        return []
    usable = [key for key in keys if key.get('state', 'available') == 'available']
    current = next((key for key in usable if key.get('current')), usable[0] if usable else None)
    rows = []
    for key in keys:
        state = key.get('state', 'available')
        status = EXA_STATE_LABELS.get(state) or ('使用中' if key is current else '待用')
        detail = (f"免费 {usd(key.get('monthlyRemainingUsd'))} + 赠送 {usd(key.get('bonusRemainingUsd'))}"
                  f" · 本月已用 {usd(key.get('spentUsd'))} · {int(number(key.get('calls')))} 次")
        rows.append({
            'label': str(key.get('label') or f"Key {key.get('number')}"),
            'status': status,
            'remaining': f"{usd(key.get('remainingUsd'))} / {usd(key.get('budgetUsd'))}",
            'detail': detail,
            'active': key is current,
            'exhausted': status == '已用完',
        })
    return rows


def exa_key_header(exa):
    keys = list((exa or {}).get('keys') or [])
    order = ' > '.join(str(key.get('label') or f"Key {key.get('number')}") for key in keys)
    reset = datetime.fromtimestamp(number((exa or {}).get('resetAt')) / 1000, TZ)
    return f'按 {order} 顺序使用，用完顺延；{reset:%m-%d %H:%M} 重置'


def exa_key_note(exa):
    note = '余额是估算：先扣每月免费额度、再扣赠送额度，按本 bot 记录的花费计算；Exa 没有余额接口，以后台为准。'
    calls = int(number((exa or {}).get('unattributedCalls')))
    if calls:
        note += f" 另有 {calls} 次 {usd((exa or {}).get('unattributedSpentUsd'))} 未记录 key。"
    return note


def catchup_lines(run):
    """Title and item lines for the overnight meme catch-up panel."""
    if not isinstance(run, dict) or not run.get('day'):
        return None, []
    items = [item for item in run.get('items') or [] if isinstance(item, dict)]
    learned = sum(1 for item in items if item.get('status') == 'learned')
    minutes = sum(number(item.get('seconds')) for item in items) / 60
    title = f"每日补课 {run['day']} · 学会 {learned}/{len(items)} · 看视频 {minutes:.1f} 分钟"
    if run.get('status') == 'failed':
        return title, [f"补课失败：{run.get('error') or '未知原因'}"]
    if not items:
        return title, ['群聊和 B 站梗百科都没找到要学的新梗']
    source = {'group': '群聊', 'bilibili': 'B站梗百科'}
    rows = []
    for item in items:
        tag = f"［{source[item['source']]}］" if item.get('source') in source else ''
        if item.get('status') == 'learned':
            detail = item.get('meaning') or '已入梗库'
        else:
            detail = f"没学会：{item.get('error') or '证据不足'}"
        rows.append(f"{tag}{item.get('term')}：{detail}")
    return title, rows


def report_rows(report, names):
    rows = {str(row['groupId']): dict(row) for row in report.get('groups', [])}
    for group_id in names:
        rows.setdefault(str(group_id), {'groupId': str(group_id)})
    result = sorted(rows.values(), key=lambda row: (-total(row), str(row['groupId'])))
    for row in result:
        official = str(row['groupId']).startswith('qqofficial:')
        row['label'] = names.get(str(row['groupId'])) or ('官方 QQ 群' if official else str(row['groupId']))
        row['displayId'] = 'QQ 官方 Bot' if official else str(row['groupId'])
    private = dict(report.get('privateUsage') or {})
    if any(number(private.get(k)) for k in ('requests', 'llmCalls', 'searchCalls', 'jevCalls')) or total(private):
        result.append({**private, 'label': '私聊 / 后台学习 / 未归属群', 'groupId': '独立统计'})
    return result


def render_usage_report(report, names=None):
    """Returns PNG bytes per page. Zero rows still produce a useful empty report."""
    names = names or {}
    rows = report_rows(report, names)
    # Private usage is a summary attached to the last group page, not another
    # group consuming a pagination slot (12 groups + private must stay one PNG).
    private_rows = [row for row in rows if row['groupId'] == '独立统计']
    group_rows = [row for row in rows if row['groupId'] != '独立统计']
    pages = [group_rows[i:i + PAGE_SIZE] for i in range(0, len(group_rows), PAGE_SIZE)] or [[]]
    pages[-1].extend(private_rows)
    pricing = report.get('pricing') or {}
    jev = pricing.get('jev') or {}
    search = pricing.get('search') or {}
    totals = report.get('totals') or {}
    grand_total = number(pricing.get('estimatedCostCny')) + number(jev.get('jevEstimatedCostCny')) + number(search.get('searchEstimatedCostCny'))
    axis_max = max([sum(parts(row)) for row in rows] + [0.01])
    start = datetime.fromtimestamp(number(report.get('startAt')) / 1000, TZ)
    end = datetime.fromtimestamp(number(report.get('endAt')) / 1000, TZ)
    period = f'{start:%Y.%m.%d %H:%M} — {end:%m.%d %H:%M}  北京时间'
    missing = int(number(search.get('searchUnpricedCalls')))
    unknown = int(number(search.get('searchUnknownCalls')))
    unpriced_models = int(number(pricing.get('unpricedCalls')) + number(jev.get('jevUnpricedCalls')))
    incomplete = missing or unknown or unpriced_models
    search_label = 'Exa 搜索 · 已计价' if missing or unknown else 'Exa 搜索'
    search_value = money(search.get('searchEstimatedCostCny'))
    if (missing or unknown) and not number(search.get('searchPricedCalls')):
        search_value = '未计价' if missing else '待确认'
    rates = search.get('searchExchangeRates') or []
    rate_text = ' / '.join(f'{number(rate):g}' for rate in rates) if rates else f"{number(search.get('configuredUsdToCny')) or 7.2:g}（配置值）"
    notes = [f'美元兑人民币：{rate_text}；按每次调用记录的汇率换算。',
             'Exa：优先使用接口费用，否则按官网估算；本地搜索缓存命中 ¥0。',
             '缓存输入是实际支出；金额为用量估算，未扣除赠送额度或合同优惠。']
    notes.append('统计全部已记账调用，包含后台任务；尚未与平台账单自动对账，外部未记账费用不作零元处理。')
    if incomplete:
        notes.append(f'未计入金额：历史/未知搜索 {missing} 次 · 扣费待确认 {unknown} 次 · 模型未计价 {unpriced_models} 次。')
    if number(report.get('dataAvailableFrom')) > number(report.get('startAt')):
        available = datetime.fromtimestamp(number(report['dataAvailableFrom']) / 1000, TZ)
        notes.append(f'记录始于 {available:%m-%d %H:%M}，本时段数据不完整。')
    budget = report.get('costBudget') or {}
    if budget.get('enabled'):
        notes.append(f"月目标 {money(budget.get('monthlyTargetCny'))} · 本月累计估算 {money(budget.get('monthCny'))} · 剩余 {money(budget.get('monthRemainingCny'))}")
        notes.append(f"后台金额预算（不含梗百科）{money(budget.get('backgroundDailyCny'))} · 今日已用 {money(budget.get('backgroundCny'))} · 正常提问优先")
        notes.append(f"梗百科独立续学 · 今日已计价 {money((budget.get('byClass') or {}).get('curriculum'))}（已含总额）")
        if budget.get('optionalPaused'):
            notes.append('预算节流中：其他后台学习及主动插话暂缓；梗百科和正常提问继续。')
    exa = report.get('exaKeys') or {}
    exa_rows = exa_key_lines(exa)
    catchup_title, catchup_rows = catchup_lines(report.get('videoLearningCatchup'))
    breakdown = report.get('costBreakdown') or {}
    purpose_rows = breakdown.get('items') or []
    channel_rows = model_channel_rows(report)
    channel_height = 110 + len(channel_rows) * 102 if channel_rows else 0
    quota_panel = commandcode_quota_panel(report)
    if channel_rows:
        notes.append(MODEL_BILLING_NOTE)
    output = []
    for page_index, subset in enumerate(pages):
        chart_top = 420 + channel_height
        chart_bottom = chart_top + 112 + max(1, len(subset)) * 112
        # The key panel goes on the last page, between the chart and the notes.
        exa_height = 112 + len(exa_rows) * 58 if exa_rows and page_index == len(pages) - 1 else 0
        catchup_height = 84 + len(catchup_rows) * 34 if catchup_title and page_index == len(pages) - 1 else 0
        purpose_height = 136 + len(purpose_rows) * 76 if purpose_rows and page_index == len(pages) - 1 else 0
        quota_height = 410 + len(quota_panel['details']) * 58 if quota_panel and page_index == len(pages) - 1 else 0
        notes_top = chart_bottom + 31 + quota_height + exa_height + catchup_height + purpose_height
        height = notes_top + 69 + len(notes) * 31
        image = Image.new('RGB', (WIDTH, height), '#F2F5FA')
        draw = ImageDraw.Draw(image)
        def text(x, y, value, size=24, color=INK, width=None):
            value = clipped(value, size, width) if width else str(value)
            draw_rich_text(image, (x, y), value, card_font(size), color)
        draw.rounded_rectangle((32, 30, 1168, 277), radius=24, fill='#17263E')
        text(64, 54, '龙玉涛 Bot · 用量日报', 34, '#FFFFFF')
        text(64, 104, period, 21, '#B0BED2')
        text(64, 155, '已计价费用（估算 · CNY）', 23, '#B0BED2')
        text(64, 189, money(grand_total), 51, '#FFFFFF')
        text(650, 166, f"消息 {int(number(totals.get('requests'))):,}   模型调用 {int(number(totals.get('llmCalls')) + number(jev.get('jevCalls'))):,}", 24, '#FFFFFF', 460)
        text(650, 211, f"搜索 API {int(number(totals.get('searchCalls'))):,}   缓存命中 {int(number(totals.get('searchCacheHits'))):,}", 23, '#B0BED2', 460)
        metrics = [('主模型', money(pricing.get('estimatedCostCny')), COLORS[0]),
                   ('Jev', money(jev.get('jevEstimatedCostCny')), COLORS[2]),
                   (search_label, search_value, COLORS[3]),
                   ('模型输入缓存命中', percent(number(totals.get('cachedInputTokens')) + number(jev.get('jevCachedInputTokens')), number(totals.get('inputTokens')) + number(jev.get('jevInputTokens'))), COLORS[1])]
        if channel_rows:
            channels = {c['id']: c for c in report['modelChannels']}
            official = channels.get('official-api') or {}
            go = channels.get('commandcode-go') or {}
            official_value = '未计价' if official.get('estimatedCostCny') is None else money(official['estimatedCostCny'])
            metrics[:2] = [('官方 API · 已计价', official_value, COLORS[0]),
                           ('Command Code Go', f"{int(number(go.get('calls'))):,} 次", COLORS[2])]
        for i, (label, value, color) in enumerate(metrics):
            x = 32 + i * 288
            draw.rounded_rectangle((x, 297, x + 272, 400), radius=16, fill='white')
            text(x + 20, 311, label, 21, MUTED)
            text(x + 20, 345, value, 31, color, 234)
        if channel_rows:
            draw.rounded_rectangle((32, 420, 1168, chart_top - 20), radius=18, fill='white')
            text(56, 438, '模型调用渠道', 27)
            text(56, 477, MODEL_CHANNEL_NOTE, 19, MUTED, 1080)
            for i, row in enumerate(channel_rows):
                y = 515 + i * 102
                text(56, y, row['label'], 24, width=340)
                text(420, y + 2, row['billing'], 22, COLORS[0], 720)
                text(56, y + 35, row['usage'], 19, INK, 1080)
                text(56, y + 64, row['cache'], 18, MUTED, 1080)
        draw.rounded_rectangle((32, chart_top, 1168, chart_bottom + 10), radius=18, fill='white')
        text(56, chart_top + 21, '各群已计价费用与调用', 27)
        text(930, chart_top + 27, f'{page_index + 1} / {len(pages)} 页', 21, MUTED)
        for i, (label, color) in enumerate(zip(('未缓存输入', '缓存输入', '模型输出', 'Exa 搜索'), COLORS)):
            x = 56 + i * 264
            draw.rounded_rectangle((x, chart_top + 72, x + 16, chart_top + 88), radius=4, fill=color)
            text(x + 26, chart_top + 63, label, 21, MUTED)
        if not subset:
            text(56, chart_top + 134, '本时段暂无用量记录', 25, MUTED)
        for i, row in enumerate(subset):
            y = chart_top + 114 + i * 112
            text(56, y, row['label'], 24, width=1040)
            text(56, y + 38, row.get('displayId', row['groupId']), 19, MUTED, 265)
            x = 342
            draw.rounded_rectangle((x, y + 39, 971, y + 60), radius=5, fill='#F0F3F8')
            for amount, color in zip(parts(row), COLORS):
                length = amount / axis_max * 629
                if length > 0:
                    draw.rectangle((x, y + 39, x + length, y + 60), fill=color)
                    x += length
            text(988, y + 28, money(total(row)), 23, width=150)
            inputs = number(row.get('inputTokens')) + number(row.get('jevInputTokens'))
            cached = number(row.get('cachedInputTokens')) + number(row.get('jevCachedInputTokens'))
            calls = int(number(row.get('searchCalls')))
            hits = int(number(row.get('searchCacheHits')))
            details = f'输入缓存 {percent(cached, inputs)}   ·   搜索 {calls} 次 / 缓存 {hits} 次'
            if number(row.get('searchUnpricedCalls')) + number(row.get('searchUnknownCalls')):
                details += '   ·   含未计价搜索'
            channels = channel_call_summary(row)
            if channels:
                details = f'{channels}   ·   {details}'
            text(56, y + 69, details, 18, MUTED, 1080)
            if i < len(subset) - 1:
                draw.line((56, y + 103, 1140, y + 103), fill='#EDF0F5')
        if quota_height:
            top = chart_bottom + 30
            draw.rounded_rectangle((32, top, 1168, top + quota_height - 20), radius=18, fill='white')
            text(56, top + 18, quota_panel['title'], 27)
            text(56, top + 57, quota_panel['subtitle'], 19, MUTED, 1080)
            labels = {'five-hour': '5 小时限额', 'weekly': '每周限额', 'monthly': '每月限额'}
            for i, row in enumerate(quota_panel['bars']):
                x, y, bar_width = 56 + i * 366, top + 105, 342
                color = '#D86259' if row['exceeded'] else '#27A987'
                text(x, y, labels[row['id']], 23)
                text(x + 255, y - 5, row['percentage'], 30, color, 87)
                ratio = min(1, max(0, row['ratio'])) if row['ratio'] is not None else 0
                # Fill each segment proportionally: a tiny positive usage is
                # visible without representing 3% as a whole 5% block.
                count, gap = 24, 4
                segment_width = (bar_width - (count - 1) * gap) / count
                for segment in range(count):
                    left = x + segment * (segment_width + gap)
                    draw.rectangle((left, y + 46, left + segment_width, y + 70), fill='#E8EDF3')
                    fraction = min(1, max(0, ratio * count - segment))
                    if fraction > 0:
                        draw.rectangle((left, y + 46, left + max(1, segment_width * fraction), y + 70), fill=color)
                if row['ratio'] is None:
                    text(x, y + 86, '用量 / 限额未获取', 18, MUTED, bar_width)
                else:
                    text(x, y + 86, f"已用 {quota_amount(row['used'])}", 18, INK, bar_width)
                    cap_label = '上限约' if '上限约' in row['summary'] else '上限'
                    text(x, y + 114, f"{cap_label} {quota_amount(row['cap'])} · 剩余 {quota_amount(row['remaining'])}", 17, MUTED, bar_width)
                reset_label = '续订 / 重置' if row['id'] == 'monthly' else '重置'
                text(x, y + 148, f"{quota_time(row['resetAt'])} {reset_label}", 18, MUTED, bar_width)
                if row['exceeded']:
                    text(x, y + 178, '额度已耗尽', 18, color, bar_width)
            for i, row in enumerate(quota_panel['details']):
                y = top + 310 + i * 58
                text(56, y, row['label'], 20, MUTED, 280)
                text(350, y, row['summary'], 19, INK, 790)
                text(350, y + 28, row['detail'], 17, MUTED, 790)
            for i, note in enumerate(quota_panel['notes']):
                text(56, top + quota_height - 82 + i * 30, note, 18, MUTED, 1090)
        if exa_height:
            top = chart_bottom + 30 + quota_height
            draw.rounded_rectangle((32, top, 1168, top + exa_height - 20), radius=18, fill='white')
            text(56, top + 20, 'Exa Key 剩余额度', 27)
            text(330, top + 27, exa_key_header(exa), 19, MUTED, 810)
            for i, row in enumerate(exa_rows):
                y = top + 70 + i * 58
                color = MUTED if row['exhausted'] else (COLORS[1] if row['active'] else INK)
                draw.rounded_rectangle((56, y + 6, 68, y + 18), radius=6, fill=color)
                text(80, y, f"{i + 1}. {row['label']}", 24, INK, 230)
                text(320, y + 2, row['status'], 21, color, 120)
                text(430, y, row['remaining'], 24, color, 220)
                text(660, y + 3, row['detail'], 18, MUTED, 490)
            text(56, top + exa_height - 52, exa_key_note(exa), 17, MUTED, 1090)
        if catchup_height:
            top = chart_bottom + 30 + quota_height + exa_height
            draw.rounded_rectangle((32, top, 1168, top + catchup_height - 20), radius=18, fill='white')
            text(56, top + 18, catchup_title, 25, INK, 1080)
            for i, row in enumerate(catchup_rows):
                text(56, top + 60 + i * 34, row, 19, MUTED, 1090)
        if purpose_height:
            top = chart_bottom + 30 + quota_height + exa_height + catchup_height
            draw.rounded_rectangle((32, top, 1168, top + purpose_height - 20), radius=18, fill='white')
            text(56, top + 18, '全部消费去向 · 含后台学习', 27)
            text(760, top + 22, f"合计 {money(breakdown.get('totalCostCny'))}", 26, COLORS[0], 380)
            for i, row in enumerate(purpose_rows):
                y = top + 64 + i * 76
                text(56, y, row.get('label', row.get('id', '其他')), 23, width=440)
                text(520, y, f"模型 {money(row.get('modelCostCny'))}  +  搜索 {money(row.get('searchCostCny'))}", 22, MUTED, 430)
                text(975, y, money(row.get('totalCostCny')), 24, COLORS[0], 160)
                calls = channel_call_summary(row) or f"模型 {int(number(row.get('llmCalls'))):,} 次"
                detail = f"{calls} · 搜索 {int(number(row.get('searchCalls'))):,} 次 · {int(number(row.get('tokens'))):,} token"
                if number(row.get('unpricedCalls')):
                    detail += f" · 另有 {int(number(row.get('unpricedCalls')))} 次未定价"
                text(56, y + 34, detail, 18, MUTED, 1060)
            text(56, top + purpose_height - 52, '合计仅含已计价部分；学习按调用发生日统计，未完成或重试也会产生费用。', 18, MUTED, 1090)
        for i, note in enumerate(notes):
            text(48, notes_top + i * 31, note, 19, MUTED, 1100)
        text(48, height - 41, '费用 CNY   ·   Go 套餐额度 USD   ·   用量按调用时段统计', 17, MUTED)
        buffer = io.BytesIO()
        image.save(buffer, format='PNG', optimize=True)
        output.append(buffer.getvalue())
    return output
