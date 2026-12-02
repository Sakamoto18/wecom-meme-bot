"""A disconnected OneBot must not suppress the rest of a merchant round."""
import asyncio
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from test import test_merchant_alert as fixtures
from astrbot_plugin_longtu_bridge import merchant_alert as m
from astrbot_plugin_longtu_bridge import merchant_private as p

try:
    import aiocqhttp.exceptions as sdk_exceptions
except ImportError:
    # The production verification also runs with the actual aiocqhttp SDK.
    class ApiNotAvailable(Exception):
        pass
    sdk_exceptions = SimpleNamespace(ApiNotAvailable=ApiNotAvailable)


class ReconnectTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = fixtures.DeliveryTests.asyncSetUp
    asyncTearDown = fixtures.DeliveryTests.asyncTearDown

    async def exercise_reconnect(self, failed_action):
        self.monitor.bridge.config = {
            'merchant_alert_delivery': 'group_private',
            'merchant_private_recipients': '1079175957,2584778797',
            'merchant_expiry_reminder_enabled': True,
        }
        disconnected = True
        sent = []

        async def action(name, **params):
            if name == 'get_friend_list':
                return [{'user_id': int(user)} for user in self.monitor.mentions]
            if disconnected and name == failed_action:
                raise sdk_exceptions.ApiNotAvailable()
            sent.append((name, params))
            return {'message_id': 100 + len(sent)}

        self.bot.call_action.side_effect = action
        with patch.dict(sys.modules, {'aiocqhttp.exceptions': sdk_exceptions}), \
                patch.object(p, 'fetch_icons', AsyncMock(return_value={})), \
                patch.object(p, 'render_merchant_card', return_value=b'PNG'):
            with self.assertRaises(RuntimeError):
                await self.monitor.tick(fixtures.NOW)
            destination = self.monitor.group if failed_action == 'send_group_msg' else 'private:1079175957'
            key = m.delivery_key(destination, self.snap)
            self.assertEqual(self.monitor.state.get(key)[0], 'rejected')
            # A new monitor process must retain the retryable state.
            path = self.monitor.state.db.execute('PRAGMA database_list').fetchone()[2]
            self.monitor.state.close()
            self.monitor.state = m.State(path)
            disconnected = False
            # Reconnect in the final half hour: one fresh reminder, no double send.
            late = self.snap['end'] - 900
            with patch.object(m.time, 'time', return_value=late):
                await self.monitor.tick(late)
                sent_after_recovery = len(sent)
                await self.monitor.tick(late + 60)
            self.assertEqual(len(sent), sent_after_recovery)
            self.assertEqual(self.monitor.state.get(key)[0], 'sent')
            recovered = [params for name, params in sent if name == failed_action]
            self.assertEqual(len(recovered), 1 if failed_action == 'send_group_msg' else 2)
            if failed_action == 'send_group_msg':
                self.assertEqual(recovered[0]['group_id'], 913546080)
                self.assertEqual([s['data']['qq'] for s in recovered[0]['message'] if s['type'] == 'at'], self.monitor.mentions)
            else:
                self.assertEqual([params['user_id'] for params in recovered], [1079175957, 2584778797])

    async def test_group_recovers_after_disconnect_without_repeating_late_alert(self):
        await self.exercise_reconnect('send_group_msg')

    async def test_private_recovers_after_disconnect_without_repeating_late_alert(self):
        await self.exercise_reconnect('send_private_msg')

    async def test_timeout_without_history_receipt_stays_held(self):
        with patch.dict(sys.modules, {'aiocqhttp.exceptions': sdk_exceptions}):
            self.bot.call_action.side_effect = asyncio.TimeoutError()
            with self.assertRaises(asyncio.TimeoutError):
                await self.monitor.tick(fixtures.NOW)
            key = m.delivery_key(self.monitor.group, self.snap)
            self.assertEqual(self.monitor.state.get(key)[0], 'uncertain')
            self.bot.call_action.reset_mock()
            self.bot.call_action.side_effect = [dict(user_id='bot'), {'messages': []}]
            self.assertEqual(await self.monitor.tick(fixtures.NOW + 40), 'uncertain')
            self.assertNotIn('send_group_msg', [c.args[0] for c in self.bot.call_action.call_args_list])
