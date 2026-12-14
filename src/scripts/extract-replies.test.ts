import { describe, expect, it } from 'vitest'
import { extractReplyLinks } from './extract-replies'

// The shape X's TweetDetail sent in December 2026: the reply's parent is named in
// the tweet's own `legacy`, which (unlike a User's) X still fills in.
function tweet(id: string, legacy: Record<string, unknown>, extra = {}) {
  return { __typename: 'Tweet', rest_id: id, legacy, ...extra }
}

function entry(result: unknown) {
  return { content: { itemContent: { tweet_results: { result } } } }
}

describe('extractReplyLinks', () => {
  it('names the post each reply answers and its author, in response order', () => {
    const json = {
      data: {
        instructions: [
          {
            entries: [
              entry(tweet('1', { id_str: '1' })),
              entry(
                tweet('2', {
                  in_reply_to_status_id_str: '1',
                  in_reply_to_screen_name: 'parent_author',
                }),
              ),
              entry(
                tweet('3', {
                  in_reply_to_status_id_str: '2',
                  in_reply_to_screen_name: 'replier',
                }),
              ),
            ],
          },
        ],
      },
    }
    expect(extractReplyLinks(json)).toEqual([
      { tweetId: '2', parentId: '1', parentAuthor: 'parent_author' },
      { tweetId: '3', parentId: '2', parentAuthor: 'replier' },
    ])
  })

  it('finds a reply that is itself quoted', () => {
    const quoted = tweet('9', {
      in_reply_to_status_id_str: '8',
      in_reply_to_screen_name: 'someone',
    })
    const host = tweet('10', {}, { quoted_status_result: { result: quoted } })
    expect(extractReplyLinks(entry(host))).toEqual([
      { tweetId: '9', parentId: '8', parentAuthor: 'someone' },
    ])
  })

  it('skips a reply X sent without its parent post, which nothing can be judged by', () => {
    const json = entry(tweet('2', { in_reply_to_screen_name: 'someone' }))
    expect(extractReplyLinks(json)).toEqual([])
  })

  it('answers nothing for a primitive, null or an empty response', () => {
    expect(extractReplyLinks(null)).toEqual([])
    expect(extractReplyLinks('x')).toEqual([])
    expect(extractReplyLinks({})).toEqual([])
  })
})
