from __future__ import annotations
"""Opt-in transport orchestration. Legacy implementation remains the default.

Only changed methods live here; shared business rules remain in main.py.
Loaded lazily after the registered plugin class is defined.
"""
from .main import *
from .adapters import Target, DeliveryError, LegacyOneBotAdapter, transport_for, select_platform
from .adapters.codec import OneBotCodec
from .adapter_group_context import fetch_recent_group_context


class AdapterBridge(LongtuQqBridge):
    _raw_text = staticmethod(OneBotCodec._raw_text)
    _rich_segments_from_components = staticmethod(OneBotCodec._rich_segments_from_components)
    _rich_segments = classmethod(OneBotCodec._rich_segments.__func__)
    _components_from_raw_message = staticmethod(OneBotCodec._components_from_raw_message)

    async def _handle_internal_send_video(self, request: web.Request):
        expected = self._api_token()
        provided = request.headers.get('Authorization', '').removeprefix('Bearer ').strip()
        if not expected or not hmac.compare_digest(provided, expected):
            return web.json_response({'ok': False, 'error': 'unauthorized'}, status=401)
        try:
            body = await request.json()
            group_id = str(body.get('group_id') or '').strip()
            video_url = str(body.get('video_url') or '').strip()
            if not group_id.isdigit() or not video_url.startswith(('http://', 'https://')):
                raise ValueError('group_id 或 video_url 无效')
            platform = self._qq_platform()
            if not platform:
                raise RuntimeError('QQ 平台未连接')
            session = f'{platform.meta().id}:GroupMessage:{group_id}'
            sent = await transport_for(self).send_session(self.context,
                session, MessageChain([Comp.Video(file=video_url)]),
            )
            if not sent:
                raise RuntimeError('未找到 QQ 平台实例')
            return web.json_response({'ok': True})
        except Exception as error:
            logger.error(f'QQ 主动视频发送失败：{error}')
            return web.json_response(
                {'ok': False, 'error': str(error)}, status=400,
            )

    async def _react_media_share(self, event: AstrMessageEvent) -> bool:
        """Use QQ's native message reaction instead of sending a visible message."""
        if not self._media_group_enabled(event):
            return False
        message_id = str(
            getattr(getattr(event, "message_obj", None), "message_id", "") or "",
        ).strip()
        bot = getattr(event, "bot", None)
        adapter = transport_for(self, bot=bot)
        if not message_id or not adapter.available:
            logger.debug("QQ 原生消息回应不可用：缺少 message_id 或 OneBot bot")
            return False
        emoji_id = str(
            os.getenv("QQ_MEDIA_ACK_EMOJI_ID")
            or self.config.get("media_ack_emoji_id")
            or "128524"
        ).strip()
        if not emoji_id:
            return False
        try:
            numeric_message_id = int(message_id)
        except ValueError:
            numeric_message_id = message_id
        await adapter.react(str(numeric_message_id), emoji_id)
        return True

    async def _react_media_result(self, event: AstrMessageEvent, success: bool) -> bool:
        """给发分享链接那条消息挂上成功/失败对应的原生表情回应。"""
        emoji_id = self._media_result_emoji_id(event, success)
        if not emoji_id:
            return False
        bot = getattr(event, 'bot', None)
        adapter = transport_for(self, bot=bot)
        if not adapter.available:
            return False
        message_id = str(getattr(getattr(event, 'message_obj', None), 'message_id', '') or '').strip()
        if not message_id:
            logger.debug('媒体结果回应：缺少分享消息 message_id')
            return False
        try:
            numeric_message_id = int(message_id)
        except ValueError:
            numeric_message_id = message_id
        await adapter.react(str(numeric_message_id), emoji_id)
        logger.info(
            f'媒体结果回应：success={success} emoji={emoji_id} message_id={numeric_message_id}',
        )
        return True

    async def _call_video_send(self, bot, action: str, destination: dict, video_url: str):
        adapter = transport_for(self, bot=bot)
        return await adapter.send_video(adapter.target(destination), video_url)

    async def _call_video_forward(self, bot, destination: dict, message_id):
        adapter = transport_for(self, bot=bot)
        return await adapter.forward_video(adapter.target(destination), message_id)

    async def _send_video_from_backend(
        self,
        event: AstrMessageEvent,
        message: dict,
        *,
        react_result: bool = True,
        send_failure_notice: bool = True,
    ) -> bool:
        """Send one video directly: RespondStage swallows errors after a yield.

        Multi-video shares use this as a fallback after trying one native
        forward record.  In that path reactions and failure notices are sent
        once for the whole bundle by the caller.
        """
        private = event.is_private_chat()
        action = 'send_private_msg' if private else 'send_group_msg'
        destination = ({'user_id': int(event.get_sender_id())} if private
                       else {'group_id': int(event.get_group_id())})
        source_id = str(getattr(getattr(event, 'message_obj', None), 'message_id', '') or '')
        started = time.monotonic()
        logger.info(f'视频发送开始：target={destination} source_message_id={source_id}')
        try:
            video_url = str(message.get('url') or '')
            if not video_url:
                raise RuntimeError('视频地址缺失')
            account = str(getattr(getattr(event, 'message_obj', None), 'self_id', '') or '')
            if callable(getattr(event, 'get_self_id', None)):
                account = str(event.get_self_id() or account)
            if not private and account and message.get('provider') in {
                'bilibili', 'xiaohongshu', 'douyin', 'kuaishou',
            }:
                if not getattr(self, 'video_delivery_cache', None):
                    self.video_delivery_cache = VideoDeliveryCache(logger=logger)
                receipt = await asyncio.wait_for(self.video_delivery_cache.deliver(
                    transport_for(self, event=event).cache_account(event, account), str(message.get('mediaCacheKey') or video_url),
                    lambda: self._call_video_send(event.bot, action, destination, video_url),
                    lambda source: self._call_video_forward(event.bot, destination, source),
                ), timeout=VIDEO_SEND_TIMEOUT_SECONDS)
            else:
                receipt = await self._call_video_send(event.bot, action, destination, video_url)
        except Exception as error:
            timed_out = isinstance(error, asyncio.TimeoutError) or bool(
                re.search(r'timeout|timed out|超时', str(error), re.IGNORECASE))
            logger.warning(
                f'视频发送未成功：target={destination} source_message_id={source_id} '
                f'duration_ms={int((time.monotonic() - started) * 1000)} '
                f'error={type(error).__name__}: {error}',
            )
            if react_result:
                with contextlib.suppress(Exception):
                    await self._react_media_result(event, False)
            # A client-side timeout does not cancel an upload already accepted
            # by QQ. Do not retry blindly or falsely claim it was interrupted.
            notice = ('视频发送等待超时，暂未收到 QQ 成功回执，可能仍在发送。建议点击分享前往平台观看。'
                      if timed_out else '视频发送失败，未收到 QQ 成功回执。请稍后重试，或点击分享前往平台观看。')
            if send_failure_notice:
                try:
                    segments = [{'type': 'text', 'data': {'text': notice}}]
                    if source_id:
                        segments.insert(0, {'type': 'reply', 'data': {'id': source_id}})
                    await asyncio.wait_for(transport_for(self, event=event).send(
                        Target.from_event(event), segments,
                    ), timeout=15)
                except Exception as notice_error:
                    logger.warning(f'视频发送失败提示也未送达：{notice_error}')
            return False
        logger.info(
            f'视频发送成功：target={destination} source_message_id={source_id} '
            f'message_id={receipt.get("message_id", "")} '
            f'delivery={receipt.get("delivery", "upload")} reused_from={receipt.get("reused_message_id", "")} '
            f'duration_ms={int((time.monotonic() - started) * 1000)}',
        )
        if react_result:
            with contextlib.suppress(Exception):
                await self._react_media_result(event, True)
        return True

    async def _send_video_bundle_from_backend(self, event: AstrMessageEvent, messages: list[dict]) -> bool:
        """Send several videos as one QQ merged-forward record.

        NapCat accepts video components in forward nodes.  If a particular
        OneBot build rejects remote video nodes, the caller falls back to the
        normal per-video upload path, preserving delivery instead of dropping
        the whole share.
        """
        videos = [item for item in messages
                  if isinstance(item, dict) and str(item.get('url') or '').startswith(('http://', 'https://'))]
        if len(videos) < 2:
            return False
        bot = getattr(event, 'bot', None)
        adapter = transport_for(self, bot=bot)
        if not adapter.available:
            return False
        private = event.is_private_chat()
        destination = ({'user_id': int(event.get_sender_id())} if private
                        else {'group_id': int(event.get_group_id())})
        action = 'send_private_forward_msg' if private else 'send_group_forward_msg'
        sender_id = str(event.get_self_id() or '2170902293')
        sender_name = str(getattr(getattr(event, 'message_obj', None), 'self_id', '') or '龙玉涛')
        nodes = [{
            'type': 'node',
            'data': {
                'uin': sender_id,
                'name': sender_name,
                'content': [{'type': 'video', 'data': {'file': str(item['url'])}}],
            },
        } for item in videos]
        try:
            result = await asyncio.wait_for(adapter.send_forward(Target.from_event(event), nodes), timeout=VIDEO_SEND_TIMEOUT_SECONDS)
            if isinstance(result, dict) and (
                result.get('status') == 'failed' or result.get('retcode', 0) not in (0, None)
            ):
                raise RuntimeError('QQ 多视频合并转发接口返回失败')
            logger.info(
                f'多视频合并转发已发送：target={destination} videos={len(videos)} result={result!r}',
            )
            return True
        except asyncio.TimeoutError as error:
            raise DeliveryError('send_forward', 'unknown', 'timeout') from error
        except Exception as error:
            if isinstance(error, DeliveryError) and error.outcome == 'unknown':
                raise
            logger.warning(
                f'多视频合并转发失败，将逐条发送：target={destination} '
                f'videos={len(videos)} error={error}',
            )
            return False

    async def _deliver_learning_results(self) -> int:
        platform = self._qq_platform()
        bot = getattr(platform, "bot", None) if platform else None
        token = self._api_token()
        if not bot or not token or not self.session or self.session.closed:
            return 0
        headers = {"Authorization": f"Bearer {token}"}
        async with self.session.get(
            self._learning_api_url("deliveries"),
            params={"limit": 10, "lease_ms": 60_000},
            headers=headers,
        ) as response:
            if response.status != 200:
                raise RuntimeError(f"学习投递接口返回 HTTP {response.status}")
            body = await response.json(content_type=None)
        sent_count = 0
        for delivery in body.get("deliveries") or []:
            sent, error = False, ""
            official_result = None
            if getattr(self, 'config', {}).get('official_trial_enabled', False):
                from .official_trial import mirror_learning
                official_result = await mirror_learning(self, delivery.get("payload") or {}, delivery_id=str(delivery.get("deliveryId") or ""))
            planned = learning_delivery_message(delivery.get("payload") or {})
            if official_result is not None:
                sent, error = official_result, "" if official_result else "官方投递未确认"
            elif not planned:
                error = "投递目标无效"
            else:
                action, destination, message = planned
                try:
                    # Queue leases/retries belong to the existing backend contract.
                    # Preserve its receipt semantics until it supports an
                    # explicit durable unknown state; do not claim exactly-once.
                    result = await LegacyOneBotAdapter(bot).send(
                        Target("group" if "group_id" in destination else "private",
                               next(iter(destination.values()))), message)
                    failed = isinstance(result, dict) and (
                        result.get("status") == "failed" or result.get("retcode", 0) not in (0, None)
                    )
                    sent, error = (not failed), ("OneBot 发送失败" if failed else "")
                except Exception as send_error:
                    error = str(send_error)[:300]
            logger.info(
                f"视频学梗投递：kind={delivery.get('kind')} target={planned[1] if planned else '-'} "
                f"sent={sent}{' error=' + error if error else ''}",
            )
            async with self.session.post(
                self._learning_api_url("receipts"),
                json={"delivery_id": delivery.get("deliveryId"), "sent": sent, "error": error},
                headers=headers,
            ) as receipt:
                if receipt.status != 200:
                    logger.warning(f"视频学梗回执失败：HTTP {receipt.status}")
            sent_count += int(sent)
        return sent_count

    async def _send_crazy_thursday(self, target_date) -> int:
        platform = self._qq_platform()
        bot = getattr(platform, "bot", None) if platform else None
        if not bot:
            raise RuntimeError("未找到已启用的 aiocqhttp 平台")
        # 定时推送按用户要求覆盖机器人当前加入的全部群；不继承允许群或
        # crazy_thursday_groups 的旧筛选，避免新增群静默漏收。每个时点只
        # 生成一条，再复用给所有群，控制模型调用次数。
        groups = set((await self._group_catalog()).keys())
        if not groups:
            logger.warning("疯狂星期四未发送：没有可用 QQ 群目标")
            return 0
        platform_id = platform.meta().id
        text = await self._generate_crazy_thursday_text(target_date, scheduled=True)
        sent_count = 0
        for group_id in sorted(groups):
            try:
                sent = await transport_for(self).send_session(self.context,
                    f"{platform_id}:GroupMessage:{group_id}",
                    MessageChain(chain=[Comp.Plain(text)]),
                )
                if sent:
                    sent_count += 1
                else:
                    logger.warning(f"疯狂星期四发送失败：group={group_id}")
            except Exception as error:
                logger.warning(f"疯狂星期四发送失败：group={group_id} error={error}")
        logger.info(
            f"疯狂星期四已推送：date={target_date} groups={sent_count}/{len(groups)}",
        )
        return sent_count

    def _qq_platform(self):
        return select_platform(self.context)

    async def _group_catalog(self) -> dict[str, str]:
        platform = self._qq_platform()
        bot = getattr(platform, "bot", None)
        if not bot:
            return {}
        try:
            groups = await asyncio.wait_for(
                transport_for(self, bot=bot).groups(),
                timeout=15,
            )
        except Exception as error:
            logger.warning(f"用量日报无法读取 QQ 群列表：{error}")
            return {}
        allowed_groups = self._allowed_groups()
        catalog = {}
        for group in groups or []:
            group_id = str((group or {}).get("group_id") or "").strip()
            if not group_id or (allowed_groups and group_id not in allowed_groups):
                continue
            catalog[group_id] = str((group or {}).get("group_name") or "").strip()
        return catalog

    async def _group_names(self, group_ids: list[str]) -> dict[str, str]:
        platform = self._qq_platform()
        bot = getattr(platform, "bot", None)
        names = {}
        if getattr(self, 'config', {}).get('official_trial_enabled', False):
            from .official_trial import official_group_names
            names.update(await official_group_names(self, group_ids))
        if not bot:
            return names
        for group_id in group_ids[:20]:
            if not str(group_id).isdigit():
                continue
            try:
                info = await asyncio.wait_for(
                    transport_for(self, bot=bot).group(group_id),
                    timeout=8,
                )
                name = str((info or {}).get("group_name") or "").strip()
                if name:
                    names[str(group_id)] = name
            except Exception:
                continue
        return names

    async def _group_info(self, group_id: str) -> dict[str, int]:
        """读取并短暂缓存 QQ 群员上限，供大型群策略使用。"""
        normalized_group_id = str(group_id or "").strip()
        if not normalized_group_id.isdigit():
            return {}
        now = time.monotonic()
        cached = self.group_info_cache.get(normalized_group_id)
        if cached and now - cached[0] < GROUP_INFO_CACHE_TTL_SECONDS:
            return dict(cached[1])

        platform = self._qq_platform()
        bot = getattr(platform, "bot", None) if platform else None
        if not bot:
            return {}
        try:
            info = await asyncio.wait_for(
                transport_for(self, bot=bot).group(normalized_group_id),
                timeout=8,
            )
        except Exception as error:
            logger.debug(f"读取 QQ 群 {normalized_group_id} 群员上限失败：{error}")
            return {}

        def _nonnegative_int(value):
            try:
                parsed = int(value)
            except (TypeError, ValueError):
                return None
            return parsed if parsed >= 0 else None

        result = {}
        member_count = _nonnegative_int((info or {}).get("member_count"))
        member_limit = _nonnegative_int((info or {}).get("max_member_count"))
        if member_count is not None:
            result["group_member_count"] = member_count
        if member_limit is not None:
            result["group_member_limit"] = member_limit
        self.group_info_cache[normalized_group_id] = (now, result)
        if len(self.group_info_cache) > GROUP_INFO_CACHE_MAX_ENTRIES:
            oldest_group_id = min(
                self.group_info_cache,
                key=lambda key: self.group_info_cache[key][0],
            )
            self.group_info_cache.pop(oldest_group_id, None)
        return dict(result)

    async def _send_usage_report(self, body: dict, report_text: str, recipients: list[str]) -> int:
        platform = self._qq_platform()
        if not platform:
            raise RuntimeError("未找到已启用的 aiocqhttp 平台")
        try:
            report = body["report"]
            names = await self._group_catalog()
            missing = [str(row["groupId"]) for row in report.get("groups", [])
                       if str(row["groupId"]) not in names]
            names = {**names, **(await self._group_names(missing))}
            pngs = await asyncio.to_thread(render_usage_report, report, names)
            if not pngs:
                raise RuntimeError("日报未生成图片")
            images = [base64.b64encode(png).decode("ascii") for png in pngs]
        except Exception as error:
            logger.warning(f"日报图片生成失败，回退文字：{error}")
            return await self._send_usage_report_text(report_text, recipients)
        delivered = 0
        for recipient in recipients:
            try:
                complete = True
                for encoded in images:
                    sent = await transport_for(self).send_session(self.context,
                        f"{platform.meta().id}:FriendMessage:{recipient}",
                        MessageChain(chain=[Comp.Image.fromBase64(encoded)]),
                    )
                    if not sent:
                        complete = False
                        break
                if complete:
                    delivered += 1
                    continue
                logger.warning(f"日报图片未全部送达：{recipient}")
            except Exception as error:
                logger.warning(f"日报图片发送失败：{recipient}：{error}")
            # Some accounts reject image transfer ("rich media transfer
            # failed"); the text report still reaches them.
            try:
                sent = await transport_for(self).send_session(self.context,
                    f"{platform.meta().id}:FriendMessage:{recipient}",
                    MessageChain(chain=[Comp.Plain(report_text)]),
                )
                if sent:
                    delivered += 1
                    logger.info(f"日报已改用文字发送：{recipient}")
                else:
                    logger.warning(f"日报文字回退也未送达：{recipient}")
            except Exception as error:
                logger.warning(f"日报文字回退发送失败：{recipient}：{error}")
        logger.info(f"日报已推送给 {delivered}/{len(recipients)} 个收件账号")
        return delivered

    async def _send_usage_report_text(
        self,
        report_text: str,
        recipients: list[str],
    ) -> int:
        platform = self._qq_platform()
        if not platform:
            raise RuntimeError("未找到已启用的 aiocqhttp 平台")
        platform_id = platform.meta().id
        for recipient_id in recipients:
            sent = await transport_for(self).send_session(self.context,
                f"{platform_id}:FriendMessage:{recipient_id}",
                MessageChain(chain=[Comp.Plain(report_text)]),
            )
            if not sent:
                logger.warning(f"每日用量日报发送失败：{recipient_id}")
        logger.info(f"每日用量日报已推送给 {len(recipients)} 个收件账号")
        return len(recipients)

    async def _quoted_message_chain(
        self,
        event: AstrMessageEvent,
        reply_component,
        chain: list,
        depth: int = 0,
    ) -> list:
        """引用链被适配器压缩成占位符时，从 OneBot 回捞完整消息段。"""
        current_chain = list(chain or [])
        if depth >= MAX_QUOTED_REPLY_DEPTH:
            return current_chain
        expanded_current_chain = []
        for component in current_chain:
            if isinstance(component, Comp.Reply):
                expanded_current_chain.extend(await self._quoted_message_chain(
                    event,
                    component,
                    getattr(component, "chain", None) or [],
                    depth + 1,
                ))
            else:
                expanded_current_chain.append(component)
        current_chain = expanded_current_chain
        has_rich_content = any(
            isinstance(component, (Comp.Forward, Comp.Image))
            for component in current_chain
        )
        existing_user_id, existing_name = self._quoted_author(reply_component)
        bot_user_id = str(event.get_self_id() or "").strip()
        # 机器人自己的引用可能已经带有图片和作者，适配器却丢掉了
        # OneBot image.sub_type。此时仍回捞一次 get_msg，才能区分龙图
        # 表情（sub_type=1）与需要解释的普通分享卡。
        needs_bot_image_metadata = bool(
            bot_user_id
            and existing_user_id == bot_user_id
            and any(isinstance(component, Comp.Image) for component in current_chain)
        )
        reply_id = str(getattr(reply_component, "id", "") or "").strip()
        if reply_id:
            ids = getattr(event, '_longtu_learning_quote_ids', None)
            if ids is None:
                event._longtu_learning_quote_ids = ids = []
            if reply_id not in ids and len(ids) < 12:
                ids.append(reply_id)
        bot = getattr(event, "bot", None)
        if (
            not reply_id
            or (
                has_rich_content
                and (existing_user_id or existing_name)
                and not needs_bot_image_metadata
            )
            or not bot
            or not transport_for(self, bot=bot).available
        ):
            return current_chain
        routing_params = {}
        self_id = str(getattr(event.message_obj, "self_id", "") or "").strip()
        if self_id:
            routing_params["self_id"] = self_id
        try:
            result = await asyncio.wait_for(
                transport_for(self, bot=bot).read_message(
                    reply_id,
                    **routing_params,
                ),
                timeout=15,
            )
        except Exception as error:
            logger.debug(f"引用消息 {reply_id} 回捞失败：{type(error).__name__}")
            return current_chain
        action_data = result.get("data") if isinstance(result, dict) else None
        if not isinstance(action_data, dict):
            action_data = result if isinstance(result, dict) else {}
        sender = action_data.get("sender")
        if isinstance(sender, dict):
            fetched_user_id = str(
                sender.get("user_id")
                or sender.get("userid")
                or sender.get("sender_id")
                or ""
            ).strip()
            fetched_name = str(
                sender.get("nickname")
                or sender.get("name")
                or sender.get("card")
                or ""
            ).strip()
            # AstrBot 不同适配器版本暴露的 Reply 字段不一致；把 OneBot
            # get_msg 回捞到的作者暂存到组件上，后续统一由 _quoted_author 读取。
            for attribute, value in (
                ("_longtu_quoted_user_id", fetched_user_id),
                ("_longtu_quoted_sender_name", fetched_name),
            ):
                if value:
                    try:
                        setattr(reply_component, attribute, value)
                    except Exception:
                        pass
        raw_segments = action_data.get("message")
        fetched_chain = self._components_from_raw_message(raw_segments)
        if fetched_chain:
            expanded_chain = []
            for component in fetched_chain:
                if isinstance(component, Comp.Reply):
                    nested_chain = await self._quoted_message_chain(
                        event,
                        component,
                        getattr(component, "chain", None) or [],
                        depth + 1,
                    )
                    expanded_chain.extend(nested_chain)
                else:
                    expanded_chain.append(component)
            logger.info(
                f"已从 OneBot 回捞引用消息 {reply_id} 的完整组件，"
                f"其中图片 {sum(isinstance(item, Comp.Image) for item in expanded_chain)} 张、"
                f"转发 {sum(isinstance(item, Comp.Forward) for item in expanded_chain)} 条、"
                f"引用深度不超过 {MAX_QUOTED_REPLY_DEPTH} 层",
            )
            # 动态字段在部分 AstrBot 版本上可能被组件模型拒绝。保留一份
            # 与图片顺序对应的原始 sub_type，供 _quoted_visual_chain 过滤
            # QQ 龙图表情而不误删普通机器人图片。
            quoted_image_sub_types = []
            for segment in raw_segments if isinstance(raw_segments, list) else []:
                if not isinstance(segment, dict) or str(segment.get("type") or "").lower() != "image":
                    continue
                data = segment.get("data") if isinstance(segment.get("data"), dict) else {}
                quoted_image_sub_types.append(str(data.get("sub_type") or "0"))
            try:
                setattr(reply_component, "_longtu_quoted_image_sub_types", quoted_image_sub_types)
            except Exception:
                pass
            # get_msg 是该层引用的权威消息体；不用适配器已有的精简 chain 与
            # 回捞结果拼接，否则同一句正文或同一张图可能被重复送入模型。
            return expanded_chain
        return current_chain

    async def _forward_image_base64(
        self,
        event: AstrMessageEvent,
        data: dict,
    ) -> str:
        # 合并转发里的 url/file 有时只是 QQ 生成的低清预览。只要存在
        # file/file_id，优先调用 get_image 让 NapCat 返回原图；API 失败后
        # 再回退到直接下载，兼容没有 file_id 的旧格式。
        file_ref = str(data.get("file_id") or data.get("file") or "").strip()
        bot = getattr(event, "bot", None)
        routing_params = {}
        self_id = str(getattr(event.message_obj, "self_id", "") or "").strip()
        if self_id:
            routing_params["self_id"] = self_id
        candidates = []

        async def collect(value: object) -> None:
            image = await self._download_forward_image(value)
            if image:
                candidates.append(image)

        # 原消息的 CDN URL 通常就是原图。完整读取成功后无需逐张等待
        # 不可用的 get_image；过期时再由 API 提供有效地址。
        await collect(data.get("url"))
        expected_size = int(data.get("file_size") or 0) if str(data.get("file_size") or "0").isdigit() else 0
        if candidates and (not expected_size or len(base64.b64decode(candidates[0])) >= expected_size):
            return candidates[0]

        if (file_ref
                and not file_ref.startswith(("http://", "https://", "base64://", "data:"))
                and bot
                and transport_for(self, bot=bot).available
                and not self._get_image_circuit_open()):
            try:
                result = await asyncio.wait_for(
                    transport_for(self, bot=bot).read_image(
                        file_ref,
                        **routing_params,
                    ),
                    timeout=GET_IMAGE_TIMEOUT_SECONDS,
                )
            except Exception as error:
                self._note_get_image_failure(error)
            else:
                self.get_image_failures = 0
                if isinstance(result, dict):
                    result = result.get("data") if isinstance(result.get("data"), dict) else result
                    for key in ("base64", "file", "url"):
                        await collect(result.get(key))

        # NapCat/OneBot 也可能直接给 URL 或内联 base64。
        for key in ("url", "file", "file_id"):
            if key == "url":
                continue
            await collect(data.get(key))
        # 同一图片可能同时提供缩略图 URL 和原图 file_id；选择体积最大的
        # 候选，避免先命中的低清预览遮蔽后续原图。
        return max(candidates, key=len, default="")

    async def _fetch_forward_nodes(
        self,
        event: AstrMessageEvent,
        forward_id: str,
        refresh: bool = False,
    ) -> list:
        normalized_id = str(forward_id or "").strip()
        if not normalized_id:
            return []
        now = time.monotonic()
        cached = self.forward_nodes_cache.get(normalized_id)
        if not refresh and cached and now - cached[0] <= FORWARD_CACHE_TTL_SECONDS:
            return cached[1]

        bot = getattr(event, "bot", None)
        if not bot or not transport_for(self, bot=bot).available:
            logger.warning("当前 QQ 事件没有可用的 OneBot API 客户端，无法展开合并转发")
            return []
        routing_params = {}
        self_id = str(getattr(event.message_obj, "self_id", "") or "").strip()
        if self_id:
            routing_params["self_id"] = self_id
        try:
            result = await asyncio.wait_for(
                transport_for(self, bot=bot).read_forward(
                    normalized_id,
                    **routing_params,
                ),
                timeout=20,
            )
        except Exception as error:
            logger.warning(f"合并转发内容展开失败：{type(error).__name__}")
            return cached[1] if cached else []

        if isinstance(result, dict) and isinstance(result.get("data"), dict):
            result = result["data"]
        nodes = result.get("messages") if isinstance(result, dict) else None
        if not isinstance(nodes, list):
            logger.warning("合并转发 API 未返回可解析的消息节点")
            return cached[1] if cached else []
        self.forward_nodes_cache[normalized_id] = (now, nodes)
        if len(self.forward_nodes_cache) > FORWARD_CACHE_MAX_ENTRIES:
            oldest_id = min(
                self.forward_nodes_cache,
                key=lambda key: self.forward_nodes_cache[key][0],
            )
            self.forward_nodes_cache.pop(oldest_id, None)
        return nodes

    async def _send_media_limit_card(self, event: AstrMessageEvent, response: dict) -> bool:
        """Send a source cover before a size/duration limit explanation.

        The resolver deliberately refuses to register long media, so this
        path cannot use the regular video card delivery branch. Cover delivery
        remains independent and best effort: a CDN failure must not hide the
        precise limit message.
        """
        message = next((item for item in response.get("messages", [])
                        if item.get("type") == "media-limit"), None)
        if not message or not message.get("coverUrl"):
            return False
        try:
            card = await asyncio.wait_for(self._video_card(message), timeout=12)
            if not card:
                return False
            bot = getattr(event, "bot", None)
            adapter = transport_for(self, bot=bot)
            if not adapter.available:
                return False
            private = event.is_private_chat()
            action = "send_private_msg" if private else "send_group_msg"
            destination = ({"user_id": int(event.get_sender_id())} if private
                            else {"group_id": int(event.get_group_id())})
            result = await adapter.send(
                Target.from_event(event), [{"type": "image", "data": {"file": f"base64://{card}"}}],
            )
            if isinstance(result, dict) and (result.get("status") == "failed"
                                              or result.get("retcode", 0) not in (0, None)):
                return False
            remember_outbound = getattr(self, '_remember_outbound_image', None)
            if callable(remember_outbound):
                remember_outbound(event, result, str(card))
            logger.info(f"媒体限制卡片：独立封面已发送 target={destination} result={result!r}")
            return True
        except Exception as error:
            logger.warning(f"媒体限制卡片发送失败（继续发送限制提示）：{error}")
            return False

    async def _deliver_reply_chains(self, event, reply_chains, prefix):
        """Keep text in AstrBot; deliver standalone QQ stickers via OneBot.

        RespondStage validates exact component classes, so a custom sticker
        alone is considered empty even though the OneBot serializer supports it.
        Send it directly with an acknowledgement instead of yielding that chain.
        """
        for index, original_chain in enumerate(reply_chains):
            chain = prefix + original_chain if index == 0 and prefix else original_chain
            if any(isinstance(component, QqSticker) for component in chain):
                private = event.is_private_chat()
                action = "send_private_msg" if private else "send_group_msg"
                destination = ({"user_id": int(event.get_sender_id())} if private
                               else {"group_id": int(event.get_group_id())})
                try:
                    result = await transport_for(self, event=event).send(
                        Target.from_event(event), [component.toDict() for component in chain],
                    )
                    if not isinstance(result, dict) or result.get("status") == "failed" or result.get("retcode", 0) not in (0, None):
                        raise RuntimeError("OneBot 未确认龙图发送成功")
                    data = result.get("data") if isinstance(result.get("data"), dict) else result
                    message_id = data.get("message_id")
                    if message_id is None:
                        raise RuntimeError("OneBot 龙图发送缺少 message_id 回执")
                    logger.info(f"龙图表情发送成功：target={destination} message_id={message_id}")
                except Exception as error:
                    # A timeout may already have delivered the sticker. Do not
                    # blindly resend and duplicate it; surface the failed send.
                    logger.warning(f"龙图表情发送失败：target={destination} error={error}")
                    raise
            else:
                yield transport_for(self, event=event).reply_result(event, chain)
            if index + 1 < len(reply_chains):
                await asyncio.sleep(0.12)

    async def _send_forward_from_backend(self, event: AstrMessageEvent, response: dict) -> bool:
        message = next((item for item in response.get("messages", []) if item.get("type") == "forward"), None)
        if not message:
            return False
        bot = getattr(event, "bot", None)
        adapter = transport_for(self, bot=bot)
        if not adapter.available:
            return False
        private = event.is_private_chat()
        destination = {"user_id": int(event.get_sender_id())} if private else {"group_id": int(event.get_group_id())}
        forward_action = "send_private_forward_msg" if private else "send_group_forward_msg"
        image_action = "send_private_msg" if private else "send_group_msg"
        images = [str(url) for url in message.get("images", []) if str(url).startswith(("http://", "https://"))][:18]
        if not images:
            return False
        # The introduction is a separate image. Forward nodes contain only the
        # original gallery, including its first image, in source order.
        try:
            card = await self._video_card({**message, "coverUrl": images[0]})
            if card:
                result = await adapter.send(Target.from_event(event),
                    [{"type": "image", "data": {"file": f"base64://{card}"}}])
                if isinstance(result, dict) and (result.get("status") == "failed" or result.get("retcode", 0) not in (0, None)):
                    raise RuntimeError("QQ 简介卡片接口返回失败")
                remember_outbound = getattr(self, '_remember_outbound_image', None)
                if callable(remember_outbound):
                    remember_outbound(event, result, str(card))
                logger.info(f"图文简介卡片：独立图片消息已发送 target={destination} result={result!r}")
        except Exception as error:
            logger.warning(f"图文简介卡片发送失败：{error}")
        sender_id = str(event.get_self_id() or "2170902293")
        sender_name = str(getattr(getattr(event, "message_obj", None), "self_id", "") or "龙玉涛")
        nodes = [{
            "type": "node", "data": {"uin": sender_id, "name": sender_name,
            "content": [{"type": "image", "data": {"file": url}}]},
        } for url in images]
        try:
            # Only an explicit rejection can safely fall back to individual
            # images. Missing receipts and connection errors may mean QQ has
            # already accepted the forward; never retry them automatically.
            result = await adapter.send_forward(Target.from_event(event), nodes)
            try:
                self._require_gallery_receipt(result)
            except RuntimeError:
                logger.warning('图集合并转发缺少有效回执，不重发图片')
                return False
            logger.info(f"小红书图文合并转发已发送：target={destination} images={len(images)} result={result!r}")
            return True
        except Exception as error:
            if isinstance(error, DeliveryError) and error.outcome == 'unknown':
                logger.warning(f'图集合并转发结果未确认，不重发图片：{error}')
                return False
            logger.warning(f"小红书图文合并转发失败，改为逐图发送：group={event.get_group_id()} error={error}")
            sent = 0
            for url in images:
                try:
                    result = await adapter.send(Target.from_event(event), [{"type": "image", "data": {"file": url}}])
                    self._require_gallery_receipt(result)
                    sent += 1
                except Exception as image_error:
                    logger.warning(f"小红书图片发送失败：group={event.get_group_id()} error={image_error}")
            return sent == len(images)

    async def _recent_group_context(self, event: AstrMessageEvent, payload: dict) -> dict:
        if (event.is_private_chat() or payload.get("observe_only")
                or payload.get("media_share")
                or self._reply_component(event.get_messages()) is not None
                or not self._is_explicitly_at_bot(event)):
            return {}
        try:
            context = await fetch_recent_group_context(
                event, self._forward_image_base64,
                text=self._raw_text(event),
                pure_mention=bool(payload.get("pure_bot_mention")),
                include_images=not payload.get("has_image"),
                transport=transport_for(self, event=event),
            )
            logger.info(
                f"QQ 艾特回看群聊：group={event.get_group_id()} "
                f"messages={len(context.get('messages', []))} images={len(context.get('images', []))}",
            )
            return context
        except Exception as error:
            logger.warning(f"QQ 群聊回看暂不可用，沿用已有语境：{type(error).__name__}")
            return {}

    async def rescue_pure_mention_before_default_llm(
        self,
        event: AstrMessageEvent,
    ) -> None:
        """纯 At 未进入 Adapter handler 时，在默认 LLM 调用前改走 Node。"""
        if event.get_platform_name() != "aiocqhttp":
            return
        if event.is_private_chat() or not self._group_is_allowed(event):
            return
        if not self._is_pure_bot_mention(event):
            return
        if event.get_extra("longtu_pure_mention_sent", False):
            event.call_llm = True
            event.stop_event()
            return

        event.call_llm = True
        try:
            group_info = await self._group_info(event.get_group_id())
            payload = self._pure_mention_payload(event, group_info)
            payload["recent_group_context"] = await self._recent_group_context(event, payload)
            response = await self._request_backend(payload)
        except Exception as error:
            logger.error(f"纯 At 前置兜底请求失败，保持静默以避免默认客服回复：{error}")
            event.stop_event()
            return

        reply_chain = self._reply_chain_from_backend(response)
        if reply_chain:
            await self._sleep_before_reply(event, response)
            reply_chain = self._reply_prefix(event, event.get_messages()) + reply_chain
            await transport_for(self, event=event).send_event(event, MessageChain(chain=reply_chain))
            event.set_extra("longtu_pure_mention_sent", True)
            logger.info(
                "纯 At 未进入 Adapter handler，已在默认 LLM 前改走 Node 人格回复",
            )
        else:
            logger.info("纯 At 前置兜底被 Node 判定为静默")
        event.stop_event()

    def _forward_needs_receipt(self, response, gallery_mode):
        return gallery_mode or any(item.get('type') == 'forward' for item in response.get('messages', []))

    async def _send_onebot_segments(self, event, segments):
        adapter = transport_for(self, event=event)
        if not adapter.available:
            raise RuntimeError("QQ Bot API 不支持 call_action")
        return await adapter.send(Target.from_event(event), segments)

    async def on_qq_message(self, event: AstrMessageEvent):
        async for result in self._handle_onebot_message(event):
            yield result
