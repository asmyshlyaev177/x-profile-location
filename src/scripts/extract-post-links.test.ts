import { describe, expect, it } from 'vitest'
import { extractPostLinks } from './extract-post-links'

// The shape X's TweetDetail sent in December 2026: the reply's parent is named in
// the tweet's own `legacy`, which (unlike a User's) X still fills in, and a quote
// carries its author's User node (73 of 73 quoting tweets in e2e/recordings).
function tweet(id: string, legacy: Record<string, unknown>, extra = {}) {
  return { __typename: 'Tweet', rest_id: id, legacy, ...extra }
}

function by(screenName: string) {
  return {
    core: {
      user_results: {
        result: { __typename: 'User', core: { screen_name: screenName } },
      },
    },
  }
}

function quoting(result: unknown) {
  return { quoted_status_result: { result } }
}

function entry(result: unknown) {
  return { content: { itemContent: { tweet_results: { result } } } }
}

describe('extractPostLinks', () => {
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
    expect(extractPostLinks(json)).toEqual([
      {
        tweetId: '2',
        answers: { id: '1', author: 'parent_author' },
        quotes: null,
      },
      { tweetId: '3', answers: { id: '2', author: 'replier' }, quotes: null },
    ])
  })

  it('names whose post a post quotes, and the quote’s own links after it', () => {
    const quoted = tweet(
      '9',
      { in_reply_to_status_id_str: '8', in_reply_to_screen_name: 'someone' },
      by('quoted_author'),
    )
    const host = tweet('10', {}, { ...by('host'), ...quoting(quoted) })
    expect(extractPostLinks(entry(host))).toEqual([
      { tweetId: '10', answers: null, quotes: 'quoted_author' },
      { tweetId: '9', answers: { id: '8', author: 'someone' }, quotes: null },
    ])
  })

  it('skips a reply X sent without its parent post, which nothing can be judged by', () => {
    const json = entry(tweet('2', { in_reply_to_screen_name: 'someone' }))
    expect(extractPostLinks(json)).toEqual([])
  })

  it('answers nothing for a post that neither replies nor quotes', () => {
    expect(extractPostLinks(entry(tweet('1', {}, by('a'))))).toEqual([])
  })

  it('answers nothing for a primitive, null or an empty response', () => {
    expect(extractPostLinks(null)).toEqual([])
    expect(extractPostLinks('x')).toEqual([])
    expect(extractPostLinks({})).toEqual([])
  })
})
