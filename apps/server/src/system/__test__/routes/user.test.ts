import dayjs from 'dayjs'
import { eq } from 'drizzle-orm'
import { treaty } from '@elysia/eden'
import { type Api, startApp } from '@/app'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { cache } from '@/common/cache'
import { useDb } from '@/common/db'
import { UserRepository } from '@/system/repositories/user'
import { UserPreferenceRepository } from '@/system/repositories/user-preference'
import { EmailService } from '@/system/services/email'
import { SmsService } from '@/system/services/sms'
import { userMultiFactor } from '@/system/schemas/user-multi-factor'
import { hashPassword, verifyPassword } from '@/common/utils/crypto'
import { generateTotp } from '@/common/utils/totp'

describe('用户', () => {
  let appHandle!: Awaited<ReturnType<typeof startApp>>
  let api!: ReturnType<typeof treaty<Api>>

  beforeAll(async () => {
    appHandle = await startApp()
    api = treaty<Api>(appHandle.baseUrl)
  })

  afterAll(async () => {
    if (appHandle) await appHandle.app.stop()
  })

  /** 用账号密码登录，返回鉴权头 */
  const authHeaders = async (username: string, password: string) => {
    const { data } = await api.system.oauth.token.post({
      grant_type: 'password',
      username,
      password,
    })
    return { Authorization: `Bearer ${data!.access_token}` }
  }

  /** 取出错误响应中的 message */
  const errorMessage = (error: unknown) => {
    return (error as { value?: { message?: string } } | null)?.value?.message
  }

  describe('邮箱与手机号验重', () => {
    const email = 'check-avail@gmail.com'
    const phone = '13800000530'
    const otherEmail = 'check-avail-other@gmail.com'
    const otherPhone = '13800000630'
    const unusedEmail = 'check-avail-unused@gmail.com'
    const unusedPhone = '13800000730'
    const password = 'Check123456'

    beforeAll(async () => {
      await UserRepository.save({
        name: 'check-avail',
        email,
        emailVerified: true,
        phoneNumber: phone,
        phoneNumberVerified: true,
        password: await hashPassword(password),
        createAt: dayjs(),
      })

      await UserRepository.save({
        name: 'check-avail-other',
        email: otherEmail,
        emailVerified: true,
        phoneNumber: otherPhone,
        phoneNumberVerified: true,
        password: await hashPassword(password),
        createAt: dayjs(),
      })
    })

    test('未登录时拒绝验重', async () => {
      const { status } = await api.system.user.check.email.post({ email: otherEmail })
      expect(status).toBe(401)
    })

    test('自己的邮箱与手机号视为可用', async () => {
      const headers = await authHeaders(email, password)

      const emailRes = await api.system.user.check.email.post({ email }, { headers })
      expect(emailRes.status).toBe(200)
      expect(emailRes.data!.available).toBe(true)

      const phoneRes = await api.system.user.check.phone.post({ phone }, { headers })
      expect(phoneRes.status).toBe(200)
      expect(phoneRes.data!.available).toBe(true)
    })

    test('他人已使用的邮箱与手机号不可用', async () => {
      const headers = await authHeaders(email, password)

      const emailRes = await api.system.user.check.email.post({ email: otherEmail }, { headers })
      expect(emailRes.data!.available).toBe(false)

      const phoneRes = await api.system.user.check.phone.post({ phone: otherPhone }, { headers })
      expect(phoneRes.data!.available).toBe(false)
    })

    test('未使用的邮箱与手机号可用', async () => {
      const headers = await authHeaders(email, password)

      const emailRes = await api.system.user.check.email.post({ email: unusedEmail }, { headers })
      expect(emailRes.data!.available).toBe(true)

      const phoneRes = await api.system.user.check.phone.post({ phone: unusedPhone }, { headers })
      expect(phoneRes.data!.available).toBe(true)
    })

    test('手机号格式非法时拒绝验重', async () => {
      const headers = await authHeaders(email, password)
      const { status } = await api.system.user.check.phone.post({ phone: '123456' }, { headers })
      expect(status).toBe(422)
    })

    test('10 分钟内超过 20 次验重请求返回 429', async () => {
      // 使用独立账号，避免与上方用例共享限流计数
      const headers = await authHeaders(otherEmail, password)
      for (let i = 0; i < 20; i++) {
        const { status } = await api.system.user.check.email.post(
          { email: unusedEmail },
          { headers },
        )
        expect(status).toBe(200)
      }

      const { status } = await api.system.user.check.email.post({ email: unusedEmail }, { headers })
      expect(status).toBe(429)
    })
  })

  describe('修改资料', () => {
    const email = 'edit-profile@gmail.com'
    const password = 'EditProfile123456'
    const avatar = '/api/system/file/avatar/edit-profile.png'

    let headers!: { Authorization: string }

    beforeAll(async () => {
      await UserRepository.save({
        name: 'edit-profile',
        email,
        emailVerified: true,
        password: await hashPassword(password),
        createAt: dayjs(),
      })

      headers = await authHeaders(email, password)
    })

    test('修改昵称后 userinfo 立即返回新昵称', async () => {
      // 先请求一次，让 userinfo 缓存写入旧资料
      const { data: before } = await api.system.oauth.userinfo.get({ headers })
      expect(before?.name).toBe('edit-profile')

      const { data: edited, status } = await api.system.user.edit.post(
        { name: '修改昵称' },
        { headers },
      )
      expect(status).toBe(200)
      expect(edited?.name).toBe('修改昵称')

      const { data: after } = await api.system.oauth.userinfo.get({ headers })
      expect(after?.name).toBe('修改昵称')
    })

    test('修改头像后 userinfo 立即返回新头像', async () => {
      // 上一用例结束后 userinfo 缓存已重新写入当前资料
      await api.system.oauth.userinfo.get({ headers })

      const { data: edited, status } = await api.system.user.edit.post(
        { picture: avatar },
        { headers },
      )
      expect(status).toBe(200)
      expect(edited?.picture).toBe(avatar)

      const { data: after } = await api.system.oauth.userinfo.get({ headers })
      expect(after?.picture).toBe(avatar)
    })
  })

  describe('修改邮箱', () => {
    const boundEmail = 'edit-email-bound@gmail.com'
    const boundPhone = '13800000528'
    const unboundPhone = '13800000628'
    const newBoundEmail = 'edit-email-bound-new@gmail.com'
    const newUnboundEmail = 'edit-email-unbound-new@gmail.com'
    const password = 'EditEmail123456'
    const code = '123456'

    let boundUserId!: string
    let unboundUserId!: string

    const editEmail = (
      headers: { Authorization: string },
      data: { oldEmail?: string; newEmail: string; oldCode?: string; newCode: string },
    ) => api.system.user.edit.email.post(data, { headers })

    beforeAll(async () => {
      boundUserId = (
        await UserRepository.save({
          name: 'edit-email-bound',
          email: boundEmail,
          emailVerified: true,
          phoneNumber: boundPhone,
          password: await hashPassword(password),
          createAt: dayjs(),
        })
      ).id

      unboundUserId = (
        await UserRepository.save({
          name: 'edit-email-unbound',
          phoneNumber: unboundPhone,
          password: await hashPassword(password),
          createAt: dayjs(),
        })
      ).id
    })

    afterAll(async () => {
      await Promise.all(
        [boundEmail, newBoundEmail, newUnboundEmail].map((email) =>
          cache.del(`${EmailService.KEY_PREFIX}${email}`),
        ),
      )
    })

    test('未绑定邮箱时无需旧邮箱与旧验证码即可直接绑定', async () => {
      const headers = await authHeaders(unboundPhone, password)
      await cache.set(`${EmailService.KEY_PREFIX}${newUnboundEmail}`, code, 60)

      const { data, status } = await editEmail(headers, {
        oldEmail: 'not-bound@gmail.com',
        oldCode: '000000',
        newEmail: newUnboundEmail,
        newCode: code,
      })
      expect(status).toBe(200)
      expect(data!.success).toBe(true)

      const user = await UserRepository.findById(unboundUserId)
      expect(user?.email).toBe(newUnboundEmail)
      expect(user?.emailVerified).toBe(true)
      expect(await cache.get(`${EmailService.KEY_PREFIX}${newUnboundEmail}`)).toBeUndefined()
    })

    test('已绑定邮箱时缺少旧验证码则拒绝修改', async () => {
      const headers = await authHeaders(boundPhone, password)

      const { status, error } = await editEmail(headers, {
        newEmail: newBoundEmail,
        newCode: code,
      })
      expect(status).toBe(400)
      expect(errorMessage(error)).toBe('请先验证旧邮箱')

      const user = await UserRepository.findById(boundUserId)
      expect(user?.email).toBe(boundEmail)
    })

    test('已绑定邮箱时校验通过后可修改邮箱', async () => {
      const headers = await authHeaders(boundPhone, password)
      await Promise.all([
        cache.set(`${EmailService.KEY_PREFIX}${boundEmail}`, code, 60),
        cache.set(`${EmailService.KEY_PREFIX}${newBoundEmail}`, code, 60),
      ])

      const { data, status } = await editEmail(headers, {
        oldEmail: boundEmail,
        oldCode: code,
        newEmail: newBoundEmail,
        newCode: code,
      })
      expect(status).toBe(200)
      expect(data!.success).toBe(true)

      const user = await UserRepository.findById(boundUserId)
      expect(user?.email).toBe(newBoundEmail)
      expect(await cache.get(`${EmailService.KEY_PREFIX}${boundEmail}`)).toBeUndefined()
      expect(await cache.get(`${EmailService.KEY_PREFIX}${newBoundEmail}`)).toBeUndefined()
    })
  })

  describe('修改手机号', () => {
    const boundEmail = 'edit-phone-bound@gmail.com'
    const boundPhone = '13800000529'
    const unboundEmail = 'edit-phone-unbound@gmail.com'
    const newBoundPhone = '13800000729'
    const newUnboundPhone = '13800000829'
    const password = 'EditPhone123456'
    const code = '123456'

    let boundUserId!: string
    let unboundUserId!: string

    const editPhone = (
      headers: { Authorization: string },
      data: { oldPhone?: string; newPhone: string; oldCode?: string; newCode: string },
    ) => api.system.user.edit.phone.post(data, { headers })

    beforeAll(async () => {
      boundUserId = (
        await UserRepository.save({
          name: 'edit-phone-bound',
          email: boundEmail,
          emailVerified: true,
          phoneNumber: boundPhone,
          phoneNumberVerified: true,
          password: await hashPassword(password),
          createAt: dayjs(),
        })
      ).id

      unboundUserId = (
        await UserRepository.save({
          name: 'edit-phone-unbound',
          email: unboundEmail,
          emailVerified: true,
          password: await hashPassword(password),
          createAt: dayjs(),
        })
      ).id
    })

    afterAll(async () => {
      await Promise.all(
        [boundPhone, newBoundPhone, newUnboundPhone].map((phone) =>
          cache.del(`${SmsService.KEY_PREFIX}${phone}`),
        ),
      )
    })

    test('未绑定手机号时无需旧手机号与旧验证码即可直接绑定', async () => {
      const headers = await authHeaders(unboundEmail, password)
      await cache.set(`${SmsService.KEY_PREFIX}${newUnboundPhone}`, code, 60)

      const { data, status } = await editPhone(headers, {
        oldPhone: '13900000000',
        oldCode: '000000',
        newPhone: newUnboundPhone,
        newCode: code,
      })
      expect(status).toBe(200)
      expect(data!.success).toBe(true)

      const user = await UserRepository.findById(unboundUserId)
      expect(user?.phoneNumber).toBe(newUnboundPhone)
      expect(user?.phoneNumberVerified).toBe(true)
      expect(await cache.get(`${SmsService.KEY_PREFIX}${newUnboundPhone}`)).toBeUndefined()
    })

    test('已绑定手机号时缺少旧验证码则拒绝修改', async () => {
      const headers = await authHeaders(boundPhone, password)

      const { status, error } = await editPhone(headers, {
        newPhone: newBoundPhone,
        newCode: code,
      })
      expect(status).toBe(400)
      expect(errorMessage(error)).toBe('请先验证旧手机号')

      const user = await UserRepository.findById(boundUserId)
      expect(user?.phoneNumber).toBe(boundPhone)
    })

    test('已绑定手机号时校验通过后可修改手机号', async () => {
      const headers = await authHeaders(boundPhone, password)
      await Promise.all([
        cache.set(`${SmsService.KEY_PREFIX}${boundPhone}`, code, 60),
        cache.set(`${SmsService.KEY_PREFIX}${newBoundPhone}`, code, 60),
      ])

      const { data, status } = await editPhone(headers, {
        oldPhone: boundPhone,
        oldCode: code,
        newPhone: newBoundPhone,
        newCode: code,
      })
      expect(status).toBe(200)
      expect(data!.success).toBe(true)

      const user = await UserRepository.findById(boundUserId)
      expect(user?.phoneNumber).toBe(newBoundPhone)
      expect(await cache.get(`${SmsService.KEY_PREFIX}${boundPhone}`)).toBeUndefined()
      expect(await cache.get(`${SmsService.KEY_PREFIX}${newBoundPhone}`)).toBeUndefined()
    })
  })

  describe('修改密码', () => {
    const password = 'UserPassword123456'

    /** 每个 describe 建独立用户，避免按用例名单独运行时依赖前序用例 */
    const createUser = async (email: string) => {
      const user = await UserRepository.save({
        name: 'user-password',
        email,
        emailVerified: true,
        password: await hashPassword(password),
        createAt: dayjs(),
      })
      return { userId: user.id, headers: await authHeaders(email, password) }
    }

    describe('未绑定验证方式', () => {
      const email = 'user-password@gmail.com'
      let userId!: string
      let headers!: { Authorization: string }
      /** 当前生效的密码，随用例推进变化 */
      let currentPassword = password

      const changePassword = (data: { oldPassword: string; newPassword: string }) =>
        api.system.user.password.patch(data, { headers })

      const savedPassword = async () => (await UserRepository.findById(userId))?.password ?? ''

      beforeAll(async () => {
        ;({ userId, headers } = await createUser(email))
      })

      /**
       * 修改密码接口有限流（1 秒 2 次），用例连续调用会触发 429。
       * 每个用例开始前清空当前用户的限流计数，使断言只关注业务结果。
       */
      beforeEach(async () => {
        for (const label of ['second', 'minute10']) {
          await cache.del(`rate-limit:change_password:${userId}:${label}`)
        }
      })

      test('未登录无法访问', async () => {
        const { status } = await api.system.user.password.patch({
          oldPassword: password,
          newPassword: 'UserPassword654321',
        })
        expect(status).toBe(401)
      })

      test('旧密码错误时拒绝修改', async () => {
        const { status, error } = await changePassword({
          oldPassword: 'Wrong123456',
          newPassword: 'UserPassword654321',
        })
        expect(status).toBe(400)
        expect(errorMessage(error)).toBe('旧密码不正确')
        // 失败后密码保持不变
        expect(await verifyPassword(password, await savedPassword())).toBe(true)
      })

      test('新密码不满足强度要求', async () => {
        const { status } = await changePassword({
          oldPassword: currentPassword,
          newPassword: '123456',
        })
        expect(status).toBe(422)
      })

      test('新密码不能与旧密码相同', async () => {
        const { status, error } = await changePassword({
          oldPassword: currentPassword,
          newPassword: currentPassword,
        })
        expect(status).toBe(400)
        expect(errorMessage(error)).toBe('新密码不能与旧密码相同')
      })

      test('修改成功后旧密码失效、新密码可登录', async () => {
        const newPassword = 'UserPassword654321'
        const { data, status } = await changePassword({
          oldPassword: currentPassword,
          newPassword,
        })
        expect(status).toBe(200)
        expect(data).toEqual({ success: true })

        expect(await verifyPassword(currentPassword, await savedPassword())).toBe(false)
        expect(await verifyPassword(newPassword, await savedPassword())).toBe(true)

        const { status: loginStatus } = await api.system.oauth.token.post({
          grant_type: 'password',
          username: email,
          password: newPassword,
        })
        expect(loginStatus).toBe(200)
        currentPassword = newPassword
      })
    })

    describe('已绑定验证方式', () => {
      const email = 'user-password-mfa@gmail.com'
      let userId!: string
      let headers!: { Authorization: string }
      let secret!: string
      const currentPassword = password

      const changePassword = (data: { oldPassword: string; newPassword: string }) =>
        api.system.user.password.patch(data, { headers })

      const savedPassword = async () => (await UserRepository.findById(userId))?.password ?? ''

      /**
       * 动态码有防重放保护，同一时间步长只能使用一次。
       * 绑定验证方式与后续修改密码都要校验，需清空已使用步长。
       */
      const resetUsedCounter = () =>
        useDb()
          .update(userMultiFactor)
          .set({ lastUsedCounter: null })
          .where(eq(userMultiFactor.userId, userId))

      beforeAll(async () => {
        ;({ userId, headers } = await createUser(email))
        const { data } = await api.system['multi-factor'].totp.setup.post({}, { headers })
        secret = data!.secret
        await api.system['multi-factor'].totp.confirm.post(
          { code: generateTotp(secret) },
          { headers },
        )
      })

      test('缺少第二因素会被拒绝', async () => {
        const { status, error } = await changePassword({
          oldPassword: currentPassword,
          newPassword: 'UserPassword111111',
        })
        expect(status).toBe(400)
        // 前端拦截该错误码后弹出安全验证，再带上校验结果重试
        expect((error?.value as { data?: { mfaTypes?: string[] } })?.data?.mfaTypes).toEqual([
          'totp',
        ])
        expect(await verifyPassword(currentPassword, await savedPassword())).toBe(true)
      })

      test('提供第二因素后可修改密码', async () => {
        await resetUsedCounter()

        const { status } = await api.system.user.password.patch(
          {
            oldPassword: currentPassword,
            newPassword: 'UserPassword111111',
            mfaType: 'totp',
            mfaValue: generateTotp(secret),
          },
          { headers },
        )
        expect(status).toBe(200)
        expect(await verifyPassword('UserPassword111111', await savedPassword())).toBe(true)
      })
    })
  })

  describe('外观风格设定', () => {
    const email = 'preference@gmail.com'
    const password = 'Preference123456'

    const appearance = {
      light: {
        sidebarBgColor: '255 255 255',
        sidebarBgTransparency: '0.9',
        mainBgType: 'wallpaper',
        mainBgImageUrl: '',
        mainBgBlur: 4,
      },
      dark: {
        sidebarBgColor: '21 21 25',
        sidebarBgTransparency: '0.95',
        mainBgType: 'image',
        mainBgImageUrl: '/api/system/file/background.png',
        mainBgBlur: 8,
      },
    } as const

    let userId!: string
    let headers!: { Authorization: string }

    beforeAll(async () => {
      userId = (
        await UserRepository.save({
          name: 'preference',
          email,
          emailVerified: true,
          password: await hashPassword(password),
          createAt: dayjs(),
        })
      ).id

      headers = await authHeaders(email, password)
    })

    test('未登录无法访问', async () => {
      const { status } = await api.system.user.preference.get()
      expect(status).toBe(401)
    })

    test('未保存过时不落库默认值，appearance 为 null', async () => {
      await UserPreferenceRepository.removeByUserId(userId)

      const { data, status } = await api.system.user.preference.get({ headers })
      expect(status).toBe(200)
      // 默认值只在前端维护，服务端不保存默认值
      expect(data?.appearance).toBeNull()
      expect(await UserPreferenceRepository.findByUserId(userId)).toBeUndefined()
    })

    test('省略 mainBgType 时按默认值 color 保存', async () => {
      const { light, dark } = appearance
      const { mainBgType: _lightType, ...lightWithoutType } = light
      const { mainBgType: _darkType, ...darkWithoutType } = dark

      const { data, status } = await api.system.user.preference.post(
        // 省略 mainBgType，验证服务端补默认值
        { appearance: { light: lightWithoutType, dark: darkWithoutType } },
        { headers },
      )
      expect(status).toBe(200)
      expect(data?.appearance?.light.mainBgType).toBe('color')
      expect(data?.appearance?.dark.mainBgType).toBe('color')
    })

    test('保存后可再次读取', async () => {
      const { data, status } = await api.system.user.preference.post({ appearance }, { headers })
      expect(status).toBe(200)
      expect(data?.appearance).toEqual(appearance)

      const { data: saved } = await api.system.user.preference.get({ headers })
      expect(saved?.appearance).toEqual(appearance)
    })

    test('再次保存会覆盖已存风格', async () => {
      // 用例自包含，不依赖其他用例的写入结果
      await api.system.user.preference.post({ appearance }, { headers })

      const updated = {
        ...appearance,
        dark: { ...appearance.dark, mainBgBlur: 12 },
      }
      const { status } = await api.system.user.preference.post({ appearance: updated }, { headers })
      expect(status).toBe(200)

      const { data } = await api.system.user.preference.get({ headers })
      // 明亮与暗黑两套互不影响
      expect(data?.appearance?.dark.mainBgBlur).toBe(12)
      expect(data?.appearance?.light).toEqual(appearance.light)
    })

    test('切换背景类型时自定义图片地址原样保存', async () => {
      const custom = {
        ...appearance,
        dark: { ...appearance.dark, mainBgType: 'color' as const },
      }
      const { status } = await api.system.user.preference.post({ appearance: custom }, { headers })
      expect(status).toBe(200)

      const { data } = await api.system.user.preference.get({ headers })
      expect(data?.appearance?.dark.mainBgType).toBe('color')
      // 类型切回纯色后，图片地址仍按提交值保存，方便用户随时切回
      expect(data?.appearance?.dark.mainBgImageUrl).toBe('/api/system/file/background.png')
    })

    test('背景图可清除（空字符串）', async () => {
      const cleared = {
        ...appearance,
        dark: { ...appearance.dark, mainBgType: 'color' as const, mainBgImageUrl: '' },
      }
      const { status } = await api.system.user.preference.post({ appearance: cleared }, { headers })
      expect(status).toBe(200)

      const { data } = await api.system.user.preference.get({ headers })
      expect(data?.appearance?.dark.mainBgImageUrl).toBe('')
    })

    test('非法风格被拒绝', async () => {
      const { status: colorStatus } = await api.system.user.preference.post(
        {
          appearance: {
            ...appearance,
            dark: { ...appearance.dark, sidebarBgColor: '21-21-25' },
          },
        },
        { headers },
      )
      expect(colorStatus).toBe(422)

      // 明亮与暗黑两套风格必须同时提交
      const { status: missingStatus } = await api.system.user.preference.post(
        // @ts-expect-error 故意缺少 dark 字段，验证服务端校验
        { appearance: { light: appearance.light } },
        { headers },
      )
      expect(missingStatus).toBe(422)

      // 外观风格必须整体提交，空对象不被接受
      const { status: emptyStatus } = await api.system.user.preference.post(
        // @ts-expect-error 故意提交空对象，验证服务端校验
        {},
        { headers },
      )
      expect(emptyStatus).toBe(422)
    })
  })
})
