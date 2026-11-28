import { t } from 'elysia'
import { controller } from '../controller'
import { createHmac, timingSafeEqual, randomUUID } from 'crypto'
import { config } from 'config/src'
import { dataDeletionRequestDao } from 'services/src/dao'
import { eraseFacebookAccount } from 'services/src/biz/identity/erasure.service'
import BadRequestError from '../../errors/BadRequestError'
import NotFoundError from '../../errors/NotFoundError'
import logger from 'services/src/logger/logger'

function base64UrlDecode(str: string): Buffer {
  // Replace URL-safe chars and add padding
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/')
  const pad = base64.length % 4
  if (pad) base64 += '='.repeat(4 - pad)
  return Buffer.from(base64, 'base64')
}

function verifySignedRequest(signedRequest: string, appSecret: string) {
  const parts = signedRequest.split('.')
  if (parts.length !== 2) {
    throw new BadRequestError('Invalid signed_request format')
  }

  const [encodedSig, payload] = parts
  const sig = base64UrlDecode(encodedSig)
  const data = JSON.parse(base64UrlDecode(payload).toString('utf-8'))

  if (!data.algorithm || data.algorithm.toUpperCase() !== 'HMAC-SHA256') {
    throw new BadRequestError('Unsupported signed_request algorithm')
  }

  const expectedSig = createHmac('sha256', appSecret).update(payload).digest()

  if (sig.length !== expectedSig.length || !timingSafeEqual(sig, expectedSig)) {
    throw new BadRequestError('Invalid signed_request signature')
  }

  return data
}

export const facebookController = controller('/facebook')
  .post(
    '/data-deletion',
    async ({ body, security }: any) => {
      const appSecret = config.oauth.facebook.clientSecret
      if (!appSecret) {
        throw new BadRequestError('Facebook app secret not configured')
      }

      const data = verifySignedRequest(body.signed_request, appSecret)
      const facebookUserId: string = data.user_id

      if (!facebookUserId) {
        throw new BadRequestError('No user_id in signed_request')
      }

      const confirmationCode = randomUUID()
      // The person behind the account, in every org, as the Data Deletion page promises; each org
      // they leave keeps an admin (`erasure.service.ts`). Their sessions end at the next request.
      const erased = await eraseFacebookAccount(facebookUserId, security?.validator)
      await dataDeletionRequestDao.create({
        confirmationCode,
        facebookUserId,
        ...(erased.found ? { status: 'completed', completedAt: new Date() } : { status: 'user_not_found' }),
      } as any)

      // Ids and counts only: the person is gone, their address stays out of the log too.
      logger.info(
        erased.found
          ? `Facebook data deletion ${confirmationCode}: ${erased.memberships} membership(s) and ${erased.timeEntries} time entries deleted, ${erased.adminsMade} admin(s) made, ${erased.orgsDeleted} org(s) deleted`
          : `Facebook data deletion ${confirmationCode}: no account linked`,
      )
      if (erased.billedOrgsLeft.length) {
        logger.error(
          `Facebook data deletion ${confirmationCode}: org(s) ${erased.billedOrgsLeft.join(', ')} left without an active member while Stripe still bills them. Cancel the subscription in Stripe, then delete the org in the app pod (deleteOrgAndContents, policy/orgs.ts).`,
        )
      }

      return {
        url: `https://tickytack.app/deletion-status?id=${confirmationCode}`,
        confirmation_code: confirmationCode,
      }
    },
    {
      body: t.Object({
        signed_request: t.String(),
      }),
    },
  )
  .get('/data-deletion/status/:code', async ({ params: { code } }) => {
    const request = await dataDeletionRequestDao.findByConfirmationCode(code)
    if (!request) {
      throw new NotFoundError('No deletion request found with this confirmation code')
    }
    return {
      confirmationCode: request.confirmationCode,
      status: request.status,
      createdAt: request.createdAt,
      completedAt: request.completedAt || null,
    }
  })
