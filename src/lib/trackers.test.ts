import {describe, expect, it} from 'vitest'
import {isTrackingPixel} from './trackers'

const src = 'https://example.com/picture.png'

describe('isTrackingPixel', () => {
    it.each([
        {width: '1', height: '1'},
        {width: '0'},
        {height: '2'},
        {width: ' 1px '},
        {width: '1.0'},
        {style: 'width:1px;height:1px'},
        {style: 'border: 0; HEIGHT: 0 !important'},
        {style: 'max-height: 1px'},
        {style: 'display:none'},
        {style: 'color: red; display : none !important;'},
        {style: 'visibility: hidden'},
        {width: '600', style: 'width: 1px'},
    ])('is true for an image declared invisible: %j', attributes => {
        expect(isTrackingPixel({src, ...attributes})).toBe(true)
    })

    it.each([
        {},
        {width: null, height: null, style: null},
        {width: '', height: ''},
        {width: '3', height: '3'},
        {width: '16', height: '16'},
        {width: '100%'},
        {width: '1%'},
        {width: '1em'},
        {width: 'auto'},
        {style: 'width: 100%; height: auto'},
        {style: 'height: 1em; max-height: 1em'},
        {style: 'max-width: 100%'},
        {style: 'border-width: 1px; line-height: 1; min-width: 0; margin: 0'},
        {style: 'display: block; visibility: visible'},
        {style: 'width: 1px; width: 300px'},
        {width: '1', style: 'width: 100%'},
        {style: 'nonsense'},
    ])('is false for a picture: %j', attributes => {
        expect(isTrackingPixel({src, ...attributes})).toBe(false)
    })

    it.each([
        'https://medium.com/_/stat?event=post.clientViewed&referrerSource=full_rss&postId=1',
        'https://pixel.wp.com/b.gif?host=example.com&blog=1',
        'http://stats.wordpress.com/b.gif?host=example.com',
        '//stats.wp.com/g.gif',
        'http://feeds.feedburner.com/~r/Example/~4/abc',
        'http://feeds.example.com/~r/example/index/~4/abc',
        'http://da.feedsportal.com/r/1/a2.img',
        'https://blogger.googleusercontent.com/tracker/1/2',
        'https://www.google-analytics.com/collect?v=1&t=event',
        'https://www.facebook.com/tr?id=1&ev=PageView&noscript=1',
        'https://track.hubspot.com/__ptq.gif?a=1',
        'https://stats.example.org/matomo.php?idsite=1&rec=1',
        'https://eotrx.substackcdn.com/open?token=x',
        'https://example.us1.list-manage.com/track/open.php?u=1&id=2',
        'https://ir-na.amazon-adsystem.com/e/ir?t=x',
        ' HTTPS://MEDIUM.COM/_/stat?event=x ',
    ])('knows the tracker %s', url => {
        expect(isTrackingPixel({src: url})).toBe(true)
        expect(isTrackingPixel({src: url, width: '600', height: '400'})).toBe(true)
    })

    it.each([
        'https://cdn-images-1.medium.com/max/1024/1*x.gif',
        'https://medium.com/_/static/picture.png',
        'https://notmedium.com/_/stat',
        'https://medium.com.example.org/_/stat',
        'https://example.com/a.png?ref=https://medium.com/_/stat',
        'https://i0.wp.com/example.com/stats.wordpress.com/b.gif',
        'https://s.w.org/images/core/emoji/14.0.0/72x72/2122.png',
        'https://blogger.googleusercontent.com/img/b/x/s320/a.jpg',
        'https://substackcdn.com/image/fetch/w_1456,c_limit/https%3A%2F%2Fexample.com%2Fopen.png',
        'https://ws-na.amazon-adsystem.com/widgets/q?_encoding=UTF8&ASIN=1&Format=_SL160_',
        'https://example.com/tracking/pixel-art.png',
        '/images/a.png',
        'a.png',
        'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
        'https://',
        'http://[bad',
    ])('leaves %s alone', url => {
        expect(isTrackingPixel({src: url})).toBe(false)
    })

    it.each([null, undefined, '', '  '])('is false without a src (%j)', missing => {
        expect(isTrackingPixel({src: missing, width: '1', height: '1'})).toBe(false)
    })
})
