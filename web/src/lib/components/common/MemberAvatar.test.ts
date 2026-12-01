import { fireEvent, render } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import MemberAvatar from './MemberAvatar.svelte'

/*
 * Requirements: an avatar shows the account's picture when it has one, and
 * otherwise, or when the picture fails to load, the first letter of the shown
 * name. Only http(s) pictures load, without sending the page as referrer.
 */

describe('MemberAvatar', () => {
  // FR-PROFILE-061
  it('shows the picture without a referrer', () => {
    const { container } = render(MemberAvatar, {
      name: 'Ada Lovelace',
      avatarUrl: 'https://id.example/ada.png',
    })
    const image = container.querySelector('img')
    expect(image).not.toBeNull()
    expect(image).toHaveAttribute('src', 'https://id.example/ada.png')
    expect(image).toHaveAttribute('alt', '')
    expect(image).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(container).not.toHaveTextContent('A')
  })

  // FR-PROFILE-061
  it('falls back to the letter when the picture fails to load', async () => {
    const { container } = render(MemberAvatar, {
      name: 'ada',
      avatarUrl: 'https://id.example/ada.png',
    })
    const image = container.querySelector('img') as HTMLImageElement
    await fireEvent.error(image)
    expect(container.querySelector('img')).toBeNull()
    expect(container).toHaveTextContent('A')
  })

  // FR-PROFILE-061
  it('shows the letter without a picture or for a non-http picture', () => {
    const plain = render(MemberAvatar, { name: 'grace' })
    expect(plain.container.querySelector('img')).toBeNull()
    expect(plain.container).toHaveTextContent('G')

    const unsafe = render(MemberAvatar, {
      name: 'Alan',
      avatarUrl: 'javascript:alert(1)',
    })
    expect(unsafe.container.querySelector('img')).toBeNull()
    expect(unsafe.container).toHaveTextContent('A')
  })

  it('tries a new picture after the previous one failed', async () => {
    const { container, rerender } = render(MemberAvatar, {
      name: 'ada',
      avatarUrl: 'https://id.example/old.png',
    })
    await fireEvent.error(container.querySelector('img') as HTMLImageElement)
    expect(container.querySelector('img')).toBeNull()

    await rerender({ name: 'ada', avatarUrl: 'https://id.example/new.png' })
    expect(container.querySelector('img')).toHaveAttribute(
      'src',
      'https://id.example/new.png',
    )
  })
})
